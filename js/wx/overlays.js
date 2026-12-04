/*
 * overlays.js — lazy weather/hazard overlays:
 *   SEVERE RISK (SPC outlooks), FRONTS / PRESSURE (WPC coded surface analysis),
 *   LIGHTNING (nowCOAST strike density), EARTHQUAKES (USGS).
 * Nothing is requested until the matching toggle is switched on.
 */
(function () {
  'use strict';

  const AW = window.AW;
  const AWX = window.AWX;
  const U = AWX && AWX.util;
  if (!AW || !AW.map || !U) return;
  const map = AW.map;
  const $ = id => document.getElementById(id);

  function cityContext() {
    const c = AW.getCityContext ? AW.getCityContext() : null;
    return c && Number.isFinite(c.lat) ? c : { city: 'Frisco', state: 'TX', lat: 33.155, lng: -96.823 };
  }

  function milesBetween(lat1, lon1, lat2, lon2) {
    const R = 3958.8, r = d => d * Math.PI / 180;
    const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function compass(lat1, lon1, lat2, lon2) {
    const r = d => d * Math.PI / 180;
    const y = Math.sin(r(lon2 - lon1)) * Math.cos(r(lat2));
    const x = Math.cos(r(lat1)) * Math.sin(r(lat2)) - Math.sin(r(lat1)) * Math.cos(r(lat2)) * Math.cos(r(lon2 - lon1));
    const brg = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(brg / 45) % 8];
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SEVERE RISK — SPC convective outlooks
  // ═══════════════════════════════════════════════════════════════════════════
  const SPC = (() => {
    const BASE = 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer';
    const LAYERS = {
      1: { CAT: 1, TOR: 3, HAIL: 5, WIND: 7 },
      2: { CAT: 9, TOR: 11, HAIL: 13, WIND: 15 },
      3: { CAT: 17, PROB: 19 }
    };
    const TYPE_NAMES = { CAT: 'Categorical', TOR: 'Tornado', HAIL: 'Hail', WIND: 'Wind', PROB: 'Any severe' };
    const FALLBACK_FILL = { 2: '#c1e9c1', 3: '#66a366', 4: '#ffe066', 5: '#ffa366', 6: '#e06666', 8: '#ee99ee' };
    let active = false;
    let day = [1, 2, 3].includes(Number(U.store.get('spc.day', 1))) ? Number(U.store.get('spc.day', 1)) : 1;
    let type = U.store.get('spc.type', 'CAT');
    let layer = null;
    let lastFetch = 0;
    let controller = null;
    const status = t => U.setStatus($('spc-status'), t[0], t[1]);

    function validType() {
      const avail = Object.keys(LAYERS[day]);
      if (!avail.includes(type)) type = day === 3 ? (type === 'CAT' ? 'CAT' : 'PROB') : (type === 'PROB' ? 'CAT' : type);
      if (!avail.includes(type)) type = 'CAT';
    }

    function syncButtons() {
      validType();
      document.querySelectorAll('#spc-day-row [data-val]').forEach(b => b.classList.toggle('on', Number(b.getAttribute('data-val')) === day));
      document.querySelectorAll('#spc-type-row [data-val]').forEach(b => {
        const v = b.getAttribute('data-val');
        const avail = !!LAYERS[day][v];
        b.hidden = !avail;
        b.classList.toggle('on', v === type);
      });
    }

    function isSig(p) { return /SIGN/i.test(String(p.label || '')) || /significant/i.test(String(p.label2 || '')); }

    function style(f) {
      const p = f.properties || {};
      if (isSig(p)) return { color: '#111', weight: 1.6, dashArray: '5 4', fillColor: '#000', fillOpacity: 0.12, opacity: 0.95 };
      return {
        color: p.stroke || '#666',
        weight: 1.6,
        fillColor: p.fill || FALLBACK_FILL[p.dn] || '#888',
        fillOpacity: type === 'CAT' ? 0.16 : 0.2,
        opacity: 0.95
      };
    }

    function timesText(p) {
      const issue = U.parseCompactUtc(p.issue), valid = U.parseCompactUtc(p.valid), expire = U.parseCompactUtc(p.expire);
      return {
        issue: U.fmtDateTime(issue),
        window: U.fmtTime(valid, true) + ' → ' + U.fmtTime(expire, true)
      };
    }

    function renderLegend(features) {
      const el = $('spc-legend');
      if (!el) return;
      const seen = new Map();
      features.forEach(f => {
        const p = f.properties || {};
        const key = (p.label2 || p.label || p.dn) + '';
        if (!seen.has(key)) seen.set(key, { dn: p.dn || 0, text: p.label2 || p.label || ('DN ' + p.dn), fill: isSig(p) ? 'transparent' : (p.fill || FALLBACK_FILL[p.dn] || '#888'), sig: isSig(p) });
      });
      const rows = Array.from(seen.values()).sort((a, b) => (b.sig ? -1 : b.dn) - (a.sig ? -1 : a.dn));
      el.innerHTML = rows.length
        ? rows.map(r => '<div class="wx-key-row"><span class="wx-swatch' + (r.sig ? ' hatch' : '') + '" style="background:' + U.esc(r.fill) + '"></span>' + U.esc(r.text) + '</div>').join('')
        : '';
    }

    async function load() {
      if (!active) return;
      if (controller) controller.abort();
      controller = new AbortController();
      validType();
      const id = LAYERS[day][type];
      status(['Loading SPC day ' + day + ' ' + TYPE_NAMES[type].toLowerCase() + ' outlook…', 'busy']);
      const params = new URLSearchParams({
        where: '1=1',
        outFields: 'dn,label,label2,stroke,fill,valid,expire,issue',
        returnGeometry: 'true',
        outSR: '4326',
        geometryPrecision: '4',
        f: 'geojson'
      });
      try {
        const data = await U.fetchJSON(BASE + '/' + id + '/query?' + params, { cache: 'no-store', signal: controller.signal });
        if (!active) return;
        lastFetch = Date.now();
        const feats = (data.features || []).slice().sort((a, b) => {
          const pa = a.properties || {}, pb = b.properties || {};
          if (isSig(pa) !== isSig(pb)) return isSig(pa) ? 1 : -1;
          return (pa.dn || 0) - (pb.dn || 0);
        });
        if (layer) map.removeLayer(layer);
        layer = L.geoJSON({ type: 'FeatureCollection', features: feats }, {
          pane: 'wxRiskPane',
          style,
          onEachFeature: (f, l) => {
            const p = f.properties || {};
            const t = timesText(p);
            l.bindPopup('<div class="wx-popup"><div class="wx-popup-title">SPC DAY ' + day + ' · ' + U.esc(TYPE_NAMES[type].toUpperCase()) + '</div>' +
              '<div class="wx-popup-big">' + U.esc(p.label2 || p.label || '') + '</div>' +
              '<div>Valid ' + U.esc(t.window) + '</div><div>Issued ' + U.esc(t.issue) + '</div></div>');
          }
        }).addTo(map);
        renderLegend(feats);
        if (!feats.length) {
          status(['No day ' + day + ' ' + TYPE_NAMES[type].toLowerCase() + ' risk areas in the current outlook.', 'ok']);
        } else {
          const t = timesText(feats[0].properties || {});
          status(['Day ' + day + ' ' + TYPE_NAMES[type] + ' · valid ' + t.window + ' · issued ' + t.issue, 'ok']);
        }
      } catch (err) {
        if (err.name === 'AbortError') return;
        status(['SPC outlook unavailable: ' + err.message, 'err']);
      }
    }

    function setActive(on) {
      active = !!on;
      U.pane('wxRiskPane', 380, true);
      U.syncToggle('ovl-btn-spc', 'ovl-spc-block', active);
      if (active) { syncButtons(); load(); }
      else {
        if (controller) controller.abort();
        if (layer) { map.removeLayer(layer); layer = null; }
        const lg = $('spc-legend');
        if (lg) lg.innerHTML = '';
      }
    }

    function refresh(force) {
      if (active && (force || Date.now() - lastFetch > 10 * 60 * 1000)) load();
    }

    $('ovl-btn-spc')?.addEventListener('click', () => setActive(!active));
    document.querySelectorAll('#spc-day-row [data-val]').forEach(b => b.addEventListener('click', () => {
      day = Number(b.getAttribute('data-val')) || 1;
      U.store.set('spc.day', day);
      syncButtons();
      if (active) load();
    }));
    document.querySelectorAll('#spc-type-row [data-val]').forEach(b => b.addEventListener('click', () => {
      type = b.getAttribute('data-val');
      U.store.set('spc.type', type);
      syncButtons();
      if (active) load();
    }));
    syncButtons();

    return { id: 'spc', isActive: () => active, refresh, setActive };
  })();

  // ═══════════════════════════════════════════════════════════════════════════
  // FRONTS / PRESSURE — WPC coded surface analysis (via api.weather.gov)
  // ═══════════════════════════════════════════════════════════════════════════
  const Fronts = (() => {
    const COD_LIST = 'https://api.weather.gov/products/types/COD/locations/SUS';
    const CHART = 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/natl_fcst_wx_chart/MapServer';
    const STYLE = {
      COLD: { color: '#2f7bff' },
      WARM: { color: '#ff3b3b' },
      STNRY: { color: '#ff3b3b', alt: '#2f7bff' },
      OCFNT: { color: '#b45cff' },
      TROF: { color: '#d4924a' }
    };
    const NAMES = { COLD: 'Cold front', WARM: 'Warm front', STNRY: 'Stationary front', OCFNT: 'Occluded front', TROF: 'Trough' };
    let active = false;
    let frontsLayer = null;
    let centersLayer = null;
    let lastFetch = 0;
    let controller = null;
    const status = (t, k) => U.setStatus($('fronts-status'), t, k);

    function decodeCoord(tok) {
      let flip = 1;
      let s = tok;
      if (s[0] === '-') { flip = -1; s = s.slice(1); }
      const split = Math.floor(s.length / 2);
      const la = s.slice(0, split), lo = s.slice(split);
      const lat = parseFloat(la.slice(0, 2) + '.' + la.slice(2)) * flip;
      const lon = -parseFloat(lo.slice(0, 3) + '.' + lo.slice(3));
      return [lat, lon];
    }

    function parseBulletin(text) {
      const lines = String(text || '').split(/\r?\n/);
      const groups = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const parts = line.split(/\s+/);
        while (i + 1 < lines.length && /^[0-9]/.test(lines[i + 1].trim())) {
          parts.push(...lines[++i].trim().split(/\s+/));
        }
        groups.push(parts);
      }
      const out = { validMs: null, highs: [], lows: [], fronts: [], isForecast: /FORECAST|PROG/i.test(text) };
      let year = null;
      for (const parts of groups) {
        const head = parts[0];
        if (head === 'VALID' || (head === 'SURFACE' && parts.includes('VALID'))) {
          const s = parts[parts.length - 1].replace(/Z$/, '');
          if (/^\d{12}$/.test(s)) {
            out.validMs = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10));
          } else if (/^\d{6}$/.test(s)) {
            const now = new Date();
            const y = year || now.getUTCFullYear();
            let ms = Date.UTC(y, +s.slice(0, 2) - 1, +s.slice(2, 4), +s.slice(4, 6));
            if (ms - Date.now() > 3 * 86400000) ms = Date.UTC(y - 1, +s.slice(0, 2) - 1, +s.slice(2, 4), +s.slice(4, 6));
            out.validMs = ms;
          }
        } else if (head === 'HIGHS' || head === 'LOWS') {
          let p = null;
          for (const tok of parts.slice(1)) {
            if (!/^-?\d+$/.test(tok)) continue;
            if (tok.length <= 4 && /^[891]/.test(tok)) { p = parseInt(tok, 10); continue; }
            const [lat, lon] = decodeCoord(tok);
            if (Number.isFinite(lat) && Number.isFinite(lon)) (head === 'HIGHS' ? out.highs : out.lows).push({ p, lat, lon });
          }
        } else if (STYLE[head]) {
          let strength = null;
          let toks = parts.slice(1);
          if (toks.length && /^[A-Z]/.test(toks[0])) { strength = toks[0]; toks = toks.slice(1); }
          const coords = toks.filter(t => /^-?\d+$/.test(t)).map(decodeCoord).filter(c => Number.isFinite(c[0]) && Number.isFinite(c[1]));
          if (coords.length > 1) out.fronts.push({ type: head, strength, coords });
        } else if (!year && parts.length >= 2 && /^\d{4}$/.test(parts[parts.length - 1]) && /^[A-Z]{3}$/.test(parts[parts.length - 3] || '')) {
          year = parseInt(parts[parts.length - 1], 10);
        }
      }
      return out;
    }

    async function loadCodedBulletin(signal) {
      const list = await U.fetchJSON(COD_LIST, { cache: 'no-store', signal, headers: { Accept: 'application/ld+json, application/json' } });
      const items = (list['@graph'] || list.products || []).slice(0, 6);
      if (!items.length) throw new Error('no coded surface bulletins listed');
      const ranked = items.slice().sort((a, b) => {
        const score = it => (String(it.wmoCollectiveId || '') === 'ASUS02' ? 0 : /^AS/.test(String(it.wmoCollectiveId || '')) ? 1 : 2);
        return score(a) - score(b) || String(b.issuanceTime || '').localeCompare(String(a.issuanceTime || ''));
      });
      const newest = String(items[0].issuanceTime || '');
      const pick = ranked.find(it => String(it.issuanceTime || '') >= newest.slice(0, 13)) || ranked[0];
      const url = pick['@id'] || ('https://api.weather.gov/products/' + pick.id);
      const product = await U.fetchJSON(url, { cache: 'no-store', signal, headers: { Accept: 'application/ld+json, application/json' } });
      const parsed = parseBulletin(product.productText || '');
      if (!parsed.fronts.length && !parsed.highs.length && !parsed.lows.length) throw new Error('bulletin had no features');
      parsed.source = 'WPC coded surface ' + (parsed.isForecast ? 'forecast' : 'analysis') + (/ASUS02/.test(pick.wmoCollectiveId || '') ? ' (high-res)' : '');
      parsed.issued = Date.parse(pick.issuanceTime);
      return parsed;
    }

    async function loadChartFallback(signal) {
      const featMap = { 'cold front valid': 'COLD', 'warm front valid': 'WARM', 'stationary front valid': 'STNRY', 'occluded front valid': 'OCFNT', 'trough valid': 'TROF' };
      for (const dayCfg of [{ day: 1, fronts: 2, centers: 1 }, { day: 2, fronts: 14, centers: 13 }]) {
        const q = '/query?where=1%3D1&outFields=feat,popupconte,idp_filedate&returnGeometry=true&outSR=4326&f=geojson';
        const [fr, hl] = await Promise.all([
          U.fetchJSON(CHART + '/' + dayCfg.fronts + q, { cache: 'no-store', signal }),
          U.fetchJSON(CHART + '/' + dayCfg.centers + q, { cache: 'no-store', signal })
        ]);
        const fileMs = Math.max(...(fr.features || []).map(f => Number(f.properties && f.properties.idp_filedate) || 0), 0);
        if (!fileMs || Date.now() - fileMs > 2 * 86400000) continue;
        const out = { validMs: null, highs: [], lows: [], fronts: [], source: 'WPC forecast chart · day ' + dayCfg.day, issued: fileMs, isForecast: true };
        (fr.features || []).forEach(f => {
          const t = featMap[String((f.properties || {}).feat || '').toLowerCase()];
          if (!t || !f.geometry) return;
          const lines = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
          lines.forEach(line => { if (line && line.length > 1) out.fronts.push({ type: t, strength: null, coords: line.map(c => [c[1], c[0]]) }); });
        });
        (hl.features || []).forEach(f => {
          const feat = String((f.properties || {}).feat || '').toLowerCase();
          const c = f.geometry && f.geometry.coordinates;
          if (!c) return;
          (feat.startsWith('high') ? out.highs : out.lows).push({ p: null, lat: c[1], lon: c[0] });
        });
        return out;
      }
      throw new Error('WPC chart service is stale');
    }

    // Canvas layer that draws fronts with standard pips. Pips go on the left of the
    // point order, matching MetPy's renderer for WPC coded bulletins.
    const FrontsCanvas = L.Layer.extend({
      initialize(data, options) { this._data = data; L.setOptions(this, options); },
      onAdd(m) {
        this._canvas = L.DomUtil.create('canvas', 'wx-fronts-canvas leaflet-zoom-hide');
        m.getPane(this.options.pane || 'overlayPane').appendChild(this._canvas);
        m.on('moveend zoomend resize viewreset', this._redraw, this);
        this._redraw();
      },
      onRemove(m) {
        m.off('moveend zoomend resize viewreset', this._redraw, this);
        L.DomUtil.remove(this._canvas);
        this._canvas = null;
      },
      setData(d) { this._data = d; this._redraw(); },
      _redraw() {
        const m = this._map;
        if (!m || !this._canvas) return;
        const size = m.getSize();
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const c = this._canvas;
        c.width = Math.round(size.x * dpr);
        c.height = Math.round(size.y * dpr);
        c.style.width = size.x + 'px';
        c.style.height = size.y + 'px';
        L.DomUtil.setPosition(c, m.containerPointToLayerPoint([0, 0]));
        const ctx = c.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.x, size.y);
        const fronts = (this._data && this._data.fronts) || [];
        const zoomScale = Math.max(0.75, Math.min(1.25, (m.getZoom() - 3) / 4));
        fronts.forEach(fr => drawFront(ctx, fr, fr.coords.map(ll => m.latLngToContainerPoint(ll)), zoomScale));
      }
    });

    function pathMetrics(pts) {
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
      return cum;
    }

    function pointAt(pts, cum, d) {
      let i = 1;
      while (i < cum.length - 1 && cum[i] < d) i++;
      const seg = cum[i] - cum[i - 1] || 1;
      const t = Math.max(0, Math.min(1, (d - cum[i - 1]) / seg));
      const a = pts[i - 1], b = pts[i];
      const dx = (b.x - a.x) / seg, dy = (b.y - a.y) / seg;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, dx, dy };
    }

    function strokePath(ctx, pts, color, width, dash) {
      ctx.beginPath();
      pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.setLineDash(dash || []);
      ctx.strokeStyle = 'rgba(4,8,14,.75)';
      ctx.lineWidth = width + 3;
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    function drawTriangle(ctx, p, side, size, color) {
      // Screen-space left normal of the direction (dx, dy) is (dy, -dx).
      const nx = p.dy * side, ny = -p.dx * side;
      ctx.beginPath();
      ctx.moveTo(p.x - p.dx * size, p.y - p.dy * size);
      ctx.lineTo(p.x + p.dx * size, p.y + p.dy * size);
      ctx.lineTo(p.x + nx * size * 1.35, p.y + ny * size * 1.35);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(4,8,14,.6)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    function drawSemi(ctx, p, side, size, color) {
      const ang = Math.atan2(p.dy, p.dx);
      ctx.beginPath();
      // side = +1 → bulge to screen-left (counter-clockwise from direction in y-down space)
      if (side > 0) ctx.arc(p.x, p.y, size, ang, ang + Math.PI, true);
      else ctx.arc(p.x, p.y, size, ang, ang + Math.PI, false);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(4,8,14,.6)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    function drawFront(ctx, fr, pts, zs) {
      if (pts.length < 2) return;
      const st = STYLE[fr.type];
      const width = 2.6 * zs;
      const size = 6.5 * zs;
      const spacing = 34 * zs;
      const cum = pathMetrics(pts);
      const total = cum[cum.length - 1];
      if (fr.type === 'TROF') { strokePath(ctx, pts, st.color, 2.2 * zs, [9, 6]); return; }
      if (fr.type === 'STNRY') {
        // Alternate red/blue line segments: red semicircles right, blue triangles left.
        strokePath(ctx, pts, st.color, width);
        const segs = Math.max(1, Math.floor(total / spacing));
        for (let k = 0; k < segs; k++) {
          const d0 = (k / segs) * total, d1 = ((k + 1) / segs) * total;
          const seg = [pointAt(pts, cum, d0)];
          for (let i = 1; i < pts.length - 1; i++) if (cum[i] > d0 && cum[i] < d1) seg.push(pts[i]);
          seg.push(pointAt(pts, cum, d1));
          if (k % 2) {
            ctx.beginPath();
            seg.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
            ctx.strokeStyle = st.alt;
            ctx.lineWidth = width;
            ctx.stroke();
          }
          const mid = pointAt(pts, cum, (d0 + d1) / 2);
          if (k % 2) drawTriangle(ctx, mid, 1, size, st.alt);
          else drawSemi(ctx, mid, -1, size, st.color);
        }
        return;
      }
      strokePath(ctx, pts, st.color, width);
      if (total < spacing * 0.6) return;
      const n = Math.max(1, Math.floor(total / spacing));
      const start = (total - (n - 1) * spacing) / 2;
      for (let k = 0; k < n; k++) {
        const p = pointAt(pts, cum, start + k * spacing);
        if (fr.type === 'COLD') drawTriangle(ctx, p, 1, size, st.color);
        else if (fr.type === 'WARM') drawSemi(ctx, p, 1, size, st.color);
        else if (fr.type === 'OCFNT') { if (k % 2) drawSemi(ctx, p, 1, size, st.color); else drawTriangle(ctx, p, 1, size, st.color); }
      }
    }

    function centerIcon(kind, p) {
      const hi = kind === 'H';
      return L.divIcon({
        className: '',
        html: '<div class="wx-pcenter ' + (hi ? 'hi' : 'lo') + '"><b>' + kind + '</b>' + (p ? '<span>' + p + '</span>' : '') + '</div>',
        iconSize: [34, 34],
        iconAnchor: [17, 17]
      });
    }

    function render(data) {
      U.pane('frontsPane', 395, false);
      U.pane('pcenterPane', 610, true);
      if (!frontsLayer) frontsLayer = new FrontsCanvas(data, { pane: 'frontsPane' }).addTo(map);
      else frontsLayer.setData(data);
      if (centersLayer) map.removeLayer(centersLayer);
      centersLayer = L.layerGroup();
      const valid = data.validMs ? U.fmtDateTime(data.validMs) : '—';
      [['H', data.highs], ['L', data.lows]].forEach(([kind, list]) => list.forEach(c => {
        L.marker([c.lat, c.lon], { icon: centerIcon(kind, c.p), pane: 'pcenterPane', keyboard: false })
          .bindPopup('<div class="wx-popup"><div class="wx-popup-title">' + (kind === 'H' ? 'HIGH' : 'LOW') + ' PRESSURE CENTER</div>' +
            '<div class="wx-popup-big">' + (c.p ? c.p + ' mb' : (kind === 'H' ? 'High' : 'Low')) + '</div>' +
            '<div>' + Math.abs(c.lat).toFixed(1) + '°' + (c.lat >= 0 ? 'N' : 'S') + ' ' + Math.abs(c.lon).toFixed(1) + '°W</div>' +
            '<div>Valid ' + U.esc(valid) + '</div></div>')
          .addTo(centersLayer);
      }));
      centersLayer.addTo(map);
      const counts = {};
      data.fronts.forEach(f => { counts[f.type] = (counts[f.type] || 0) + 1; });
      const summary = Object.keys(counts).map(k => counts[k] + ' ' + NAMES[k].toLowerCase() + (counts[k] > 1 ? 's' : '')).join(', ');
      status((data.validMs ? 'Valid ' + valid + ' · ' : '') + data.source + ' · ' + (summary || 'no fronts') + ' · ' + data.highs.length + ' H / ' + data.lows.length + ' L', 'ok');
    }

    async function load() {
      if (!active) return;
      if (controller) controller.abort();
      controller = new AbortController();
      status('Loading WPC surface analysis…', 'busy');
      try {
        let data;
        try {
          data = await loadCodedBulletin(controller.signal);
        } catch (err) {
          if (err.name === 'AbortError') throw err;
          console.warn('Coded surface bulletin failed, trying WPC chart service.', err);
          data = await loadChartFallback(controller.signal);
        }
        if (!active) return;
        lastFetch = Date.now();
        render(data);
      } catch (err) {
        if (err.name === 'AbortError') return;
        status('Fronts unavailable: ' + err.message, 'err');
      }
    }

    function setActive(on) {
      active = !!on;
      U.syncToggle('ovl-btn-fronts', 'ovl-fronts-block', active);
      if (active) load();
      else {
        if (controller) controller.abort();
        if (frontsLayer) { map.removeLayer(frontsLayer); frontsLayer = null; }
        if (centersLayer) { map.removeLayer(centersLayer); centersLayer = null; }
      }
    }

    function refresh(force) {
      if (active && (force || Date.now() - lastFetch > 30 * 60 * 1000)) load();
    }

    $('ovl-btn-fronts')?.addEventListener('click', () => setActive(!active));
    return { id: 'fronts', isActive: () => active, refresh, setActive, parseBulletin };
  })();

  // ═══════════════════════════════════════════════════════════════════════════
  // LIGHTNING — nowCOAST 15-minute strike density (NLDN + GLD360)
  // ═══════════════════════════════════════════════════════════════════════════
  const Lightning = (() => {
    const WMS = 'https://nowcoast.noaa.gov/geoserver/observations/lightning_detection/ows';
    let active = false;
    let layer = null;
    let layerName = 'ldn_lightning_strike_density';
    let discovered = false;
    let lastFetch = 0;
    const status = (t, k) => U.setStatus($('lightning-status'), t, k);

    async function discover() {
      if (discovered) return null;
      try {
        const xml = await U.fetchText(WMS + '?service=WMS&version=1.3.0&request=GetCapabilities', { timeout: 12000, cache: 'no-store' });
        const doc = new DOMParser().parseFromString(xml, 'text/xml');
        const names = Array.from(doc.getElementsByTagName('Layer'))
          .map(l => { const n = l.getElementsByTagName('Name')[0]; return { el: l, name: n ? n.textContent.trim() : '' }; })
          .filter(x => /lightning|strike/i.test(x.name));
        const pick = names.find(x => /density/i.test(x.name)) || names[0];
        discovered = true;
        if (!pick) return null;
        layerName = pick.name.replace(/^.*:/, '');
        const dim = Array.from(pick.el.getElementsByTagName('Dimension')).find(d => (d.getAttribute('name') || '').toLowerCase() === 'time');
        const def = dim && Date.parse(dim.getAttribute('default') || '');
        return Number.isFinite(def) ? def : null;
      } catch (err) {
        discovered = true;
        console.warn('nowCOAST capabilities unavailable; using default lightning layer name.', err);
        return null;
      }
    }

    async function load() {
      U.pane('lightningPane', 275, false);
      status('Loading lightning strike density…', 'busy');
      const validMs = await discover();
      if (!active) return;
      if (layer) map.removeLayer(layer);
      layer = L.tileLayer.wms(WMS, {
        layers: layerName,
        format: 'image/png',
        transparent: true,
        version: '1.3.0',
        opacity: 0.9,
        pane: 'lightningPane',
        updateWhenIdle: true,
        keepBuffer: 1,
        className: 'lightning-tile',
        attribution: 'Lightning: NOAA nowCOAST / NWS OPC (NLDN + GLD360)'
      });
      layer.setParams({ _ts: Math.floor(Date.now() / 60000) }, true);
      layer.on('tileerror', () => status('Some lightning tiles failed to load from nowCOAST.', 'err'));
      layer.addTo(map);
      lastFetch = Date.now();
      const legend = $('lightning-legend');
      if (legend) {
        legend.onerror = () => { legend.hidden = true; };
        legend.onload = () => { legend.hidden = false; };
        legend.src = WMS + '?service=WMS&version=1.3.0&request=GetLegendGraphic&format=image/png&layer=' + encodeURIComponent(layerName);
      }
      status('15-min strike density, ~8 km grid' + (validMs ? ' · latest ' + U.fmtTime(validMs) : '') + ' · refreshes every 5 min', 'ok');
    }

    function setActive(on) {
      active = !!on;
      U.syncToggle('ovl-btn-lightning', 'ovl-lightning-block', active);
      if (active) load();
      else if (layer) { map.removeLayer(layer); layer = null; }
    }

    function refresh(force) {
      if (!active || !layer) return;
      if (force || Date.now() - lastFetch > 5 * 60 * 1000) {
        lastFetch = Date.now();
        layer.setParams({ _ts: Math.floor(Date.now() / 60000) });
      }
    }

    $('ovl-btn-lightning')?.addEventListener('click', () => setActive(!active));
    return { id: 'lightning', isActive: () => active, refresh, setActive };
  })();

  // ═══════════════════════════════════════════════════════════════════════════
  // EARTHQUAKES — USGS real-time GeoJSON feeds
  // ═══════════════════════════════════════════════════════════════════════════
  const Quakes = (() => {
    const USGS = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/';
    const FEEDS = {
      day: { file: 'all_day.geojson', label: 'All magnitudes · past 24 h' },
      week: { file: '2.5_week.geojson', label: 'M2.5+ · past 7 days' },
      month: { file: '4.5_month.geojson', label: 'M4.5+ · past 30 days' }
    };
    let active = false;
    let feed = FEEDS[U.store.get('quakes.feed', 'week')] ? U.store.get('quakes.feed', 'week') : 'week';
    let layer = null;
    let renderer = null;
    let lastFetch = 0;
    let controller = null;
    let markersById = new Map();
    const status = (t, k) => U.setStatus($('quakes-status'), t, k);

    function ageColor(ms) {
      const h = (Date.now() - ms) / 3600000;
      if (h < 1) return '#ff2d55';
      if (h < 24) return '#ff9f0a';
      if (h < 168) return '#ffd60a';
      return '#64d2ff';
    }

    function radiusFor(mag) {
      const m = Math.max(0, Number(mag) || 0);
      return Math.max(3.5, 2.5 + Math.pow(m, 1.55) * 1.35);
    }

    function popupHtml(p, coords) {
      const depth = coords && coords[2] != null ? Number(coords[2]).toFixed(1) + ' km deep' : '';
      const city = cityContext();
      const miles = milesBetween(city.lat, city.lng, coords[1], coords[0]);
      const extras = [];
      if (p.felt) extras.push(p.felt + ' felt report' + (p.felt === 1 ? '' : 's'));
      if (p.alert) extras.push('PAGER ' + String(p.alert).toUpperCase());
      if (p.tsunami) extras.push('Tsunami flag');
      return '<div class="wx-popup"><div class="wx-popup-title">EARTHQUAKE · USGS</div>' +
        '<div class="wx-popup-big">M' + (Number(p.mag) || 0).toFixed(1) + ' ' + U.esc(p.magType || '') + '</div>' +
        '<div>' + U.esc(p.place || 'Unknown location') + '</div>' +
        '<div>' + U.esc(U.fmtDateTime(p.time)) + ' · ' + U.esc(U.ago(p.time)) + '</div>' +
        '<div>' + U.esc(depth) + ' · ' + Math.round(miles) + ' mi ' + compass(city.lat, city.lng, coords[1], coords[0]) + ' of ' + U.esc(city.city || 'city') + '</div>' +
        (extras.length ? '<div>' + U.esc(extras.join(' · ')) + '</div>' : '') +
        (p.url ? '<a class="wx-popup-link" href="' + U.esc(p.url) + '" target="_blank" rel="noopener">USGS event page →</a>' : '') +
        '</div>';
    }

    function renderList(features) {
      const el = $('quakes-list');
      if (!el) return;
      const city = cityContext();
      const near = features
        .map(f => ({ f, mi: milesBetween(city.lat, city.lng, f.geometry.coordinates[1], f.geometry.coordinates[0]) }))
        .sort((a, b) => a.mi - b.mi)
        .slice(0, 5);
      if (!near.length) { el.innerHTML = ''; return; }
      el.innerHTML = '<div class="wx-list-head">NEAREST TO ' + U.esc(String(city.city || 'CITY').toUpperCase()) + '</div>' + near.map(({ f, mi }) => {
        const p = f.properties || {};
        const c = f.geometry.coordinates;
        return '<button class="wx-list-item" data-eq="' + U.esc(f.id) + '"><b style="color:' + ageColor(p.time) + '">M' + (Number(p.mag) || 0).toFixed(1) + '</b> ' +
          Math.round(mi) + ' mi ' + compass(city.lat, city.lng, c[1], c[0]) + ' · ' + U.esc(U.ago(p.time)) + '<span>' + U.esc(p.place || '') + '</span></button>';
      }).join('');
      el.querySelectorAll('[data-eq]').forEach(btn => btn.addEventListener('click', () => {
        const m = markersById.get(btn.getAttribute('data-eq'));
        if (!m) return;
        map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 7), { duration: 0.6 });
        setTimeout(() => m.openPopup(), 650);
      }));
    }

    async function load() {
      if (!active) return;
      if (controller) controller.abort();
      controller = new AbortController();
      status('Loading USGS ' + FEEDS[feed].label.toLowerCase() + '…', 'busy');
      try {
        const data = await U.fetchJSON(USGS + FEEDS[feed].file, { cache: 'no-store', signal: controller.signal });
        if (!active) return;
        lastFetch = Date.now();
        U.pane('quakePane', 455, true);
        if (!renderer) renderer = L.svg({ pane: 'quakePane' });
        if (layer) map.removeLayer(layer);
        layer = L.featureGroup();
        markersById = new Map();
        const feats = (data.features || []).filter(f => f.geometry && Array.isArray(f.geometry.coordinates))
          .sort((a, b) => (Number(a.properties.mag) || 0) - (Number(b.properties.mag) || 0));
        feats.forEach(f => {
          const p = f.properties || {};
          const c = f.geometry.coordinates;
          const recent = Date.now() - p.time < 3600000;
          const marker = L.circleMarker([c[1], c[0]], {
            renderer,
            pane: 'quakePane',
            radius: radiusFor(p.mag),
            color: 'rgba(5,10,18,.9)',
            weight: 1,
            fillColor: ageColor(p.time),
            fillOpacity: 0.8,
            className: recent ? 'eq-recent' : ''
          });
          marker.bindTooltip('M' + (Number(p.mag) || 0).toFixed(1) + ' · ' + (p.place || ''), { direction: 'top', sticky: true });
          marker.bindPopup(popupHtml(p, c), { maxWidth: 260 });
          marker.addTo(layer);
          markersById.set(f.id, marker);
        });
        layer.addTo(map);
        const max = feats.length ? feats[feats.length - 1].properties : null;
        status(feats.length + ' quakes · ' + FEEDS[feed].label + (max ? ' · largest M' + Number(max.mag).toFixed(1) + ' ' + (max.place || '') : '') + ' · updated ' + U.fmtTime(lastFetch), 'ok');
        renderList(feats);
      } catch (err) {
        if (err.name === 'AbortError') return;
        status('USGS feed unavailable: ' + err.message, 'err');
      }
    }

    function setActive(on) {
      active = !!on;
      U.syncToggle('ovl-btn-quakes', 'ovl-quakes-block', active);
      if (active) load();
      else {
        if (controller) controller.abort();
        if (layer) { map.removeLayer(layer); layer = null; }
        markersById = new Map();
        const el = $('quakes-list');
        if (el) el.innerHTML = '';
      }
    }

    function refresh(force) {
      if (active && (force || Date.now() - lastFetch > 5 * 60 * 1000)) load();
    }

    $('ovl-btn-quakes')?.addEventListener('click', () => setActive(!active));
    U.segmented($('quakes-feed-row'), feed, v => {
      feed = FEEDS[v] ? v : 'week';
      U.store.set('quakes.feed', feed);
      if (active) load();
    });

    return { id: 'quakes', isActive: () => active, refresh, setActive };
  })();

  [SPC, Fronts, Lightning, Quakes].forEach(m => AWX.registerOverlay(m));
  AWX.overlays = { spc: SPC, fronts: Fronts, lightning: Lightning, quakes: Quakes };
})();
