/*
 * aircraft.js — live aircraft from the OpenSky Network.
 * Request path, in order of preference:
 *   1. WX_CONFIG.proxyBase set   → proxy holds the OpenSky client (Pi server or Cloudflare Worker)
 *   2. js/opensky-credentials.js → browser gets an OAuth2 token and calls OpenSky directly
 *   3. neither                   → OpenSky anonymous tier (400 credits/day)
 */
(function () {
  'use strict';

  const AW = window.AW;
  const AWX = window.AWX;
  const U = AWX && AWX.util;
  if (!AW || !AW.map || !U) return;
  const map = AW.map;
  const $ = id => document.getElementById(id);

  const OPENSKY_DIRECT = 'https://opensky-network.org/api/states/all';
  const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
  const MAX_SPAN_DEG = 4.96; // stays under 25 sq° after rounding → 1 OpenSky credit per query
  const EMERGENCY = { '7500': 'HIJACK', '7600': 'RADIO FAIL', '7700': 'EMERGENCY' };
  const CATEGORY = {
    0: 'No info', 1: 'No ADS-B category', 2: 'Light', 3: 'Small', 4: 'Large', 5: 'High vortex large', 6: 'Heavy',
    7: 'High performance', 8: 'Rotorcraft', 9: 'Glider', 10: 'Lighter-than-air', 11: 'Parachutist', 12: 'Ultralight',
    14: 'UAV', 15: 'Space vehicle', 16: 'Emergency surface vehicle', 17: 'Service vehicle', 18: 'Point obstacle',
    19: 'Cluster obstacle', 20: 'Line obstacle'
  };
  const FILTERS = {
    all: () => true,
    heli: s => s.category === 8,
    low: s => !s.onGround && s.altFt != null && s.altFt < 3000,
    emerg: s => !!EMERGENCY[s.squawk]
  };

  let active = false;
  let filter = FILTERS[U.store.get('air.filter', 'all')] ? U.store.get('air.filter', 'all') : 'all';
  let intervalSec = [15, 30, 60].includes(U.store.get('air.interval', 30)) ? U.store.get('air.interval', 30) : 30;
  let markers = new Map();
  let group = null;
  let boxLayer = null;
  let timer = null;
  let controller = null;
  let lastFetch = 0;
  let lastStates = [];
  let lastMeta = {};
  let token = { value: null, expires: 0 };

  function credentials() {
    const c = window.OPENSKY_CREDENTIALS || {};
    const id = String(c.clientId || '').trim();
    const secret = String(c.clientSecret || '').trim();
    return id && secret ? { id, secret } : null;
  }

  function sourceMode() {
    if (U.proxyBase()) return 'proxy';
    return credentials() ? 'direct' : 'anon';
  }

  const SOURCE_LABEL = {
    proxy: 'OpenSky (authenticated via proxy)',
    direct: 'OpenSky (authenticated, direct)',
    anon: 'OpenSky anonymous (400 credits/day)'
  };

  function offText() {
    const mode = sourceMode();
    if (mode === 'proxy') return 'Off · authenticated OpenSky via proxy';
    if (mode === 'direct') return 'Off · authenticated OpenSky using js/opensky-credentials.js';
    return 'Off · no OpenSky credentials or proxy set, anonymous tier will be used';
  }

  async function getToken(forceNew, signal) {
    if (!forceNew && token.value && Date.now() < token.expires - 60000) return token.value;
    const c = credentials();
    try {
      const res = await U.fetchWithTimeout(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: c.id, client_secret: c.secret }),
        cache: 'no-store',
        signal,
        timeout: 15000
      });
      const data = await res.json();
      if (!data.access_token) throw new Error('OpenSky returned no access token');
      token = { value: data.access_token, expires: Date.now() + (Number(data.expires_in) || 1800) * 1000 };
      return token.value;
    } catch (err) {
      err.stage = 'token';
      throw err;
    }
  }

  async function fetchStates(qs, signal) {
    const mode = sourceMode();
    const opts = { cache: 'no-store', signal, timeout: 15000 };
    if (mode === 'proxy') return U.fetchWithTimeout(U.proxyBase() + '/opensky/states?' + qs, opts);
    if (mode === 'anon') return U.fetchWithTimeout(OPENSKY_DIRECT + '?' + qs, opts);
    let tok = await getToken(false, signal);
    try {
      return await U.fetchWithTimeout(OPENSKY_DIRECT + '?' + qs, Object.assign({}, opts, { headers: { Authorization: 'Bearer ' + tok } }));
    } catch (err) {
      if (err.status !== 401) throw err;
      tok = await getToken(true, signal);
      return U.fetchWithTimeout(OPENSKY_DIRECT + '?' + qs, Object.assign({}, opts, { headers: { Authorization: 'Bearer ' + tok } }));
    }
  }
  let moveTimer = null;

  function status(t, k) { U.setStatus($('air-status'), t, k); }

  function queryBox() {
    const b = map.getBounds();
    const c = map.getCenter();
    let south = b.getSouth(), north = b.getNorth(), west = b.getWest(), east = b.getEast();
    let clamped = false;
    if (north - south > MAX_SPAN_DEG) { south = c.lat - MAX_SPAN_DEG / 2; north = c.lat + MAX_SPAN_DEG / 2; clamped = true; }
    if (east - west > MAX_SPAN_DEG) { west = c.lng - MAX_SPAN_DEG / 2; east = c.lng + MAX_SPAN_DEG / 2; clamped = true; }
    const r = v => Math.round(v * 100) / 100;
    return { lamin: r(Math.max(-90, south)), lamax: r(Math.min(90, north)), lomin: r(Math.max(-180, west)), lomax: r(Math.min(180, east)), clamped };
  }

  function parseStates(json) {
    const rows = (json && json.states) || [];
    return rows.map(s => ({
      icao: s[0],
      callsign: String(s[1] || '').trim(),
      country: s[2],
      lastContact: s[4] ? s[4] * 1000 : null,
      lon: s[5],
      lat: s[6],
      baroM: s[7],
      onGround: !!s[8],
      speedMs: s[9],
      track: s[10],
      vrate: s[11],
      geoM: s[13],
      squawk: s[14] ? String(s[14]) : '',
      category: s.length > 17 ? s[17] : null,
      altFt: s[7] != null ? Math.round(s[7] * 3.28084) : (s[13] != null ? Math.round(s[13] * 3.28084) : null)
    })).filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lon));
  }

  function altColor(s) {
    if (EMERGENCY[s.squawk]) return '#ff2dd4';
    if (s.onGround) return '#8a97a8';
    const a = s.altFt;
    if (a == null) return '#c7d2fe';
    if (a < 3000) return '#ff6b6b';
    if (a < 10000) return '#ffd166';
    if (a < 25000) return '#4ade80';
    return '#60a5fa';
  }

  function iconHtml(s) {
    const color = altColor(s);
    const rot = Number.isFinite(s.track) ? s.track : 0;
    const emerg = EMERGENCY[s.squawk] ? ' emerg' : '';
    if (s.category === 8) {
      return '<div class="ac-icon heli' + emerg + '" style="--ac:' + color + '"><svg viewBox="0 0 24 24" style="transform:rotate(' + rot + 'deg)">' +
        '<circle cx="12" cy="12" r="4.2" fill="' + color + '" stroke="#05080d" stroke-width="1.2"/>' +
        '<path d="M3 3 L21 21 M21 3 L3 21" stroke="' + color + '" stroke-width="1.6" stroke-linecap="round"/></svg></div>';
    }
    return '<div class="ac-icon' + emerg + (s.onGround ? ' ground' : '') + '" style="--ac:' + color + '"><svg viewBox="0 0 24 24" style="transform:rotate(' + rot + 'deg)">' +
      '<path d="M12 2 L13.6 9 L21 13 L21 14.6 L13.6 12.6 L13.2 18.2 L15.6 20 L15.6 21.4 L12 20.4 L8.4 21.4 L8.4 20 L10.8 18.2 L10.4 12.6 L3 14.6 L3 13 L10.4 9 Z" fill="' + color + '" stroke="#05080d" stroke-width="1"/></svg></div>';
  }

  function popupHtml(s) {
    const kt = s.speedMs != null ? Math.round(s.speedMs * 1.943844) + ' kt' : '—';
    const fpm = s.vrate != null ? Math.round(s.vrate * 196.85) + ' fpm' : '—';
    const geo = s.geoM != null ? Math.round(s.geoM * 3.28084).toLocaleString() + ' ft geo' : '';
    const alt = s.onGround ? 'On ground' : (s.altFt != null ? s.altFt.toLocaleString() + ' ft baro' : '—');
    const emerg = EMERGENCY[s.squawk] ? '<div class="wx-popup-alert">SQUAWK ' + s.squawk + ' · ' + EMERGENCY[s.squawk] + '</div>' : '';
    return '<div class="wx-popup"><div class="wx-popup-title">AIRCRAFT · ' + U.esc(String(s.icao || '').toUpperCase()) + '</div>' +
      emerg +
      '<div class="wx-popup-big">' + U.esc(s.callsign || 'NO CALLSIGN') + '</div>' +
      '<div>' + U.esc(alt) + (geo ? ' · ' + U.esc(geo) : '') + '</div>' +
      '<div>' + U.esc(kt) + ' · ' + (Number.isFinite(s.track) ? Math.round(s.track) + '°' : '—') + ' · ' + U.esc(fpm) + '</div>' +
      '<div>Squawk ' + U.esc(s.squawk || '—') + ' · ' + U.esc(CATEGORY[s.category] || 'Category n/a') + '</div>' +
      '<div>' + U.esc(s.country || '') + ' · seen ' + U.esc(U.ago(s.lastContact)) + '</div></div>';
  }

  function render() {
    if (!active) return;
    if (!group) {
      U.pane('aircraftPane', 640, true);
      group = L.layerGroup().addTo(map);
    }
    const shown = lastStates.filter(FILTERS[filter]);
    const keep = new Set();
    shown.forEach(s => {
      keep.add(s.icao);
      const html = iconHtml(s);
      let m = markers.get(s.icao);
      const icon = L.divIcon({ className: 'ac-marker', html, iconSize: [22, 22], iconAnchor: [11, 11] });
      if (!m) {
        m = L.marker([s.lat, s.lon], { icon, pane: 'aircraftPane', keyboard: false, zIndexOffset: EMERGENCY[s.squawk] ? 900 : 0 });
        m.bindTooltip(s.callsign || String(s.icao).toUpperCase(), { direction: 'top', offset: [0, -8] });
        m.bindPopup(popupHtml(s), { maxWidth: 240 });
        m.addTo(group);
        markers.set(s.icao, m);
      } else {
        m.setLatLng([s.lat, s.lon]);
        if (m._acHtml !== html) m.setIcon(icon);
        m.setTooltipContent(s.callsign || String(s.icao).toUpperCase());
        m.setPopupContent(popupHtml(s));
      }
      m._acHtml = html;
    });
    markers.forEach((m, k) => {
      if (!keep.has(k)) { group.removeLayer(m); markers.delete(k); }
    });
    const emerg = lastStates.filter(s => EMERGENCY[s.squawk]);
    const list = $('air-alerts');
    if (list) {
      list.innerHTML = emerg.length
        ? emerg.map(s => '<button class="wx-list-item alert" data-icao="' + U.esc(s.icao) + '"><b>' + U.esc(s.squawk) + '</b> ' + U.esc(s.callsign || s.icao) + '<span>' + U.esc(EMERGENCY[s.squawk]) + ' · ' + (s.altFt != null ? s.altFt.toLocaleString() + ' ft' : '') + '</span></button>').join('')
        : '';
      list.querySelectorAll('[data-icao]').forEach(b => b.addEventListener('click', () => {
        const m = markers.get(b.getAttribute('data-icao'));
        if (m) { map.panTo(m.getLatLng()); m.openPopup(); }
      }));
    }
    const credits = lastMeta.remaining != null ? ' · ' + Number(lastMeta.remaining).toLocaleString() + ' credits left' : '';
    const src = SOURCE_LABEL[lastMeta.mode] || 'OpenSky';
    status(shown.length + ' shown / ' + lastStates.length + ' tracked · ' + src + credits +
      (lastMeta.clamped ? ' · query box capped at 5°×5° around map center' : '') + ' · every ' + intervalSec + ' s', 'ok');
  }

  function drawBox(box) {
    if (boxLayer) { map.removeLayer(boxLayer); boxLayer = null; }
    if (!box.clamped) return;
    boxLayer = L.rectangle([[box.lamin, box.lomin], [box.lamax, box.lomax]], {
      color: 'rgba(96,165,250,.55)', weight: 1, dashArray: '6 6', fill: false, interactive: false
    }).addTo(map);
  }

  async function poll(force) {
    if (!active) return;
    clearTimeout(timer);
    if (document.hidden && !force) { schedule(); return; }
    if (controller) controller.abort();
    controller = new AbortController();
    const box = queryBox();
    const qs = 'lamin=' + box.lamin + '&lomin=' + box.lomin + '&lamax=' + box.lamax + '&lomax=' + box.lomax + '&extended=1';
    const mode = sourceMode();
    try {
      const res = await fetchStates(qs, controller.signal);
      const json = await res.json();
      if (!active) return;
      lastFetch = Date.now();
      lastStates = parseStates(json);
      const rem = res.headers.get('X-Rate-Limit-Remaining');
      lastMeta = { remaining: rem != null && rem !== '' ? Number(rem) : null, mode, clamped: box.clamped };
      drawBox(box);
      render();
    } catch (err) {
      if (err.name === 'AbortError') return;
      const blocked = err instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(err.message || '');
      if (err.status === 429) {
        const retry = err.response && Number(err.response.headers.get('X-Rate-Limit-Retry-After-Seconds'));
        status('OpenSky credit limit reached' + (retry ? ' · retry in ' + U.fmtDuration(retry) : '') + '.', 'err');
      } else if (mode === 'direct' && blocked) {
        status('The browser blocked the OpenSky ' + (err.stage === 'token' ? 'sign-in' : 'data') + ' request (CORS). OpenSky may not allow calls straight from a web page; the Pi server (/api) avoids this.', 'err');
      } else if (mode === 'direct' && err.stage === 'token') {
        status('OpenSky rejected the client ID / secret in js/opensky-credentials.js (HTTP ' + (err.status || '?') + ').', 'err');
      } else if (mode === 'anon' && blocked) {
        status('Anonymous OpenSky call was blocked by the browser. Add your API client to js/opensky-credentials.js or set WX_CONFIG.proxyBase.', 'err');
      } else if (mode === 'proxy' && (err.status === 401 || err.status === 403 || err.status === 500)) {
        status('Proxy could not authenticate with OpenSky (HTTP ' + err.status + '). Check OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET on the proxy.', 'err');
      } else {
        status('Aircraft feed unavailable: ' + err.message, 'err');
      }
    } finally {
      schedule();
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (active) timer = setTimeout(() => poll(false), intervalSec * 1000);
  }

  function onMoveEnd() {
    if (!active) return;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      if (Date.now() - lastFetch > 8000) poll(true);
    }, 1200);
  }

  function setActive(on) {
    active = !!on;
    U.syncToggle('btn-aircraft', 'air-options', active, 'HIDE AIRCRAFT', 'SHOW AIRCRAFT');
    if (active) {
      status('Requesting aircraft…', 'busy');
      map.on('moveend', onMoveEnd);
      poll(true);
    } else {
      map.off('moveend', onMoveEnd);
      clearTimeout(timer);
      clearTimeout(moveTimer);
      if (controller) controller.abort();
      if (group) { map.removeLayer(group); group = null; }
      if (boxLayer) { map.removeLayer(boxLayer); boxLayer = null; }
      markers = new Map();
      lastStates = [];
      const list = $('air-alerts');
      if (list) list.innerHTML = '';
      status(offText(), '');
    }
  }

  $('btn-aircraft')?.addEventListener('click', () => setActive(!active));
  U.segmented($('air-filter-row'), filter, v => { filter = FILTERS[v] ? v : 'all'; U.store.set('air.filter', filter); render(); });
  U.segmented($('air-interval-row'), String(intervalSec), v => { intervalSec = Number(v) || 30; U.store.set('air.interval', intervalSec); if (active) schedule(); });
  U.onVisibilityChange(visible => { if (visible && active && Date.now() - lastFetch > intervalSec * 1000) poll(true); });
  status(offText(), '');

  const mod = { id: 'aircraft', isActive: () => active, refresh: () => {}, setActive };
  AWX.registerOverlay(mod);
  AWX.aircraft = mod;
})();
