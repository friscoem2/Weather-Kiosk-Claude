/*
 * level2.js — main-thread controller for the LEVEL II radar mode.
 * Decoding and rasterising happen in level2-worker.js; this file manages the map image,
 * the radar panel controls, auto-update, and the cursor readout.
 */
(function () {
  'use strict';

  const AW = window.AW;
  const AWX = window.AWX;
  const U = AWX && AWX.util;
  const R = window.Level2Render;
  if (!AW || !AW.map || !U || !R) return;
  const map = AW.map;

  const MOMENTS = ['REF', 'VEL', 'RHO', 'ZDR'];
  const LEGEND_LABELS = {
    REF: ['5', '20', '35', '50', '65', '75 dBZ'],
    VEL: ['-80', '-40', '0', '+40', '+80 kt'],
    RHO: ['0.20', '0.60', '0.85', '0.95', '1.05 CC'],
    ZDR: ['-4', '0', '2', '4', '8 dB']
  };
  const MAX_PIXELS = 3200000;

  let worker = null;
  let reqSeq = 0;
  const pending = new Map();
  let active = false;
  let site = null;
  let moment = MOMENTS.includes(U.store.get('l2.moment', 'REF')) ? U.store.get('l2.moment', 'REF') : 'REF';
  let meta = null;
  let loadedKey = null;
  let gen = 0;
  let busyGen = -1;
  let canvas = null;
  let overlay = null;
  let renderInFlight = false;
  let renderDirty = false;
  let moveTimer = null;
  let readoutEl = null;
  let sampleBusy = false;
  let lastSampleAt = 0;

  const $ = id => document.getElementById(id);

  function setStatus(text, kind) { U.setStatus($('l2-status'), text, kind); }

  function setProgress(pct, text) {
    const wrap = $('l2-progress');
    const bar = $('l2-progress-bar');
    if (wrap) wrap.classList.add('active');
    if (bar) bar.style.width = Math.max(2, Math.min(100, pct)) + '%';
    if (text) setStatus(text, 'busy');
  }
  function hideProgress() {
    const wrap = $('l2-progress');
    if (wrap) wrap.classList.remove('active');
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('./js/wx/level2-worker.js');
    worker.onmessage = e => handleMessage(e.data || {});
    worker.onerror = e => {
      setStatus('Level II worker failed: ' + (e.message || 'unknown error'), 'err');
      hideProgress();
    };
    worker.postMessage({ type: 'config', proxyBase: U.proxyBase() });
    return worker;
  }

  function call(type, payload) {
    const id = ++reqSeq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ensureWorker().postMessage(Object.assign({ type, id }, payload || {}));
    });
  }

  function handleMessage(msg) {
    if (msg.type === 'progress') {
      const total = msg.total || 0;
      const mb = (msg.bytes / 1048576).toFixed(1);
      const pct = total ? Math.min(95, (msg.bytes / Math.max(total * 0.45, 1)) * 100) : Math.min(90, msg.records * 7);
      setProgress(pct, 'Streaming volume · ' + mb + ' MB · ' + msg.records + ' records · tilt ' + (msg.maxElev || 1));
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.type === 'error') p.reject(new Error(msg.message));
    else if (msg.type === 'aborted') { const e = new Error('aborted'); e.name = 'AbortError'; p.reject(e); }
    else p.resolve(msg);
  }

  function stationLabel() {
    const el = $('l2-site');
    if (!el) return;
    el.textContent = site ? (site.name + ' · ' + (site.label || 'NEXRAD')) : 'No station selected';
  }

  function drawLegend() {
    const prod = R.PRODUCTS[moment];
    U.drawGradientLegend($('l2-legend'), prod.stops, LEGEND_LABELS[moment]);
    const name = $('l2-product-name');
    if (name) name.textContent = prod.label.toUpperCase();
  }

  function syncMomentButtons() {
    document.querySelectorAll('#l2-moment-row [data-val]').forEach(b => b.classList.toggle('on', b.getAttribute('data-val') === moment));
  }

  function removeOverlay() {
    if (overlay) {
      try { map.removeLayer(overlay); } catch (e) { /* ignore */ }
      overlay = null;
    }
  }

  function viewportRequest() {
    const size = map.getSize();
    const zoom = map.getZoom();
    const pb = map.getPixelBounds();
    const padX = size.x * 0.2, padY = size.y * 0.2;
    const nw = map.unproject([pb.min.x - padX, pb.min.y - padY], zoom);
    const se = map.unproject([pb.max.x + padX, pb.max.y + padY], zoom);
    const w = size.x + padX * 2, h = size.y + padY * 2;
    let scale = Math.min(2, window.devicePixelRatio || 1);
    if (w * h * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (w * h));
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      bounds: {
        north: Math.min(85, nw.lat), south: Math.max(-85, se.lat),
        west: nw.lng, east: se.lng
      }
    };
  }

  function requestRender() {
    if (!active || !meta) return;
    if (renderInFlight) { renderDirty = true; return; }
    renderInFlight = true;
    const req = viewportRequest();
    const myGen = gen;
    call('render', Object.assign({ moment }, req))
      .then(msg => { if (active && myGen === gen) paint(msg); })
      .catch(err => { if (err.name !== 'AbortError') console.warn('Level II render failed', err); })
      .finally(() => {
        renderInFlight = false;
        if (renderDirty) { renderDirty = false; requestRender(); }
      });
  }

  function paint(msg) {
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'l2-canvas';
    }
    canvas.width = msg.width;
    canvas.height = msg.height;
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(msg.buffer), msg.width, msg.height), 0, 0);
    const bounds = L.latLngBounds([msg.bounds.south, msg.bounds.west], [msg.bounds.north, msg.bounds.east]);
    if (!overlay) {
      overlay = new AWX.CanvasOverlay(canvas, bounds, { pane: 'l2Pane', opacity: 0.92, interactive: false });
      overlay.addTo(map);
    } else {
      overlay.setBounds(bounds);
    }
    if (msg.missing) setStatus(R.PRODUCTS[moment].label + ' is not in this volume.', 'err');
  }

  function onMapMove() {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(requestRender, 90);
  }

  function formatSample(s) {
    if (!s) return null;
    const dist = (s.rangeKm * 0.621371).toFixed(1) + ' mi · ' + Math.round(s.az) + '°';
    if (s.value == null) return (s.flag ? s.flag.toUpperCase() : 'NO DATA') + ' · ' + dist;
    const prod = R.PRODUCTS[moment];
    const v = s.value.toFixed(prod.decimals);
    let extra = '';
    if (moment === 'VEL') extra = s.value < 0 ? ' INBOUND' : ' OUTBOUND';
    return v + ' ' + prod.unit + extra + ' · ' + dist;
  }

  function showReadout(text, point) {
    if (!readoutEl) {
      readoutEl = document.createElement('div');
      readoutEl.className = 'l2-readout';
      document.body.appendChild(readoutEl);
    }
    readoutEl.textContent = text;
    readoutEl.style.left = (point.x + 14) + 'px';
    readoutEl.style.top = (point.y + 14) + 'px';
    readoutEl.classList.add('show');
  }
  function hideReadout() {
    if (readoutEl) readoutEl.classList.remove('show');
  }

  function onMouseMove(e) {
    if (!meta || sampleBusy) return;
    const now = performance.now();
    if (now - lastSampleAt < 80) return;
    lastSampleAt = now;
    sampleBusy = true;
    const pt = { x: e.originalEvent.clientX, y: e.originalEvent.clientY };
    call('sample', { moment, lat: e.latlng.lat, lng: e.latlng.lng })
      .then(msg => { const t = formatSample(msg.sample); if (t && active) showReadout(t, pt); })
      .catch(() => {})
      .finally(() => { sampleBusy = false; });
  }

  function onMapClick(e) {
    if (!meta) return;
    const target = e.originalEvent && e.originalEvent.target;
    if (target && target.closest && target.closest('.leaflet-interactive, .leaflet-marker-icon')) return;
    if (!window.matchMedia('(pointer: coarse)').matches) return;
    call('sample', { moment, lat: e.latlng.lat, lng: e.latlng.lng }).then(msg => {
      const t = formatSample(msg.sample);
      if (t && active) L.popup({ className: 'l2-popup' }).setLatLng(e.latlng).setContent(U.esc(t)).openOn(map);
    }).catch(() => {});
  }

  function bindMap() {
    map.on('moveend zoomend resize', onMapMove);
    map.on('mousemove', onMouseMove);
    map.on('mouseout', hideReadout);
    map.on('click', onMapClick);
  }
  function unbindMap() {
    map.off('moveend zoomend resize', onMapMove);
    map.off('mousemove', onMouseMove);
    map.off('mouseout', hideReadout);
    map.off('click', onMapClick);
  }

  function updateMetaStatus() {
    if (!meta) return;
    const m = meta.moments[moment] || meta.moments.REF;
    const t = meta.volumeTime;
    const parts = [
      (meta.icao || (site && site.name) || 'RADAR'),
      meta.vcp ? 'VCP ' + meta.vcp : null,
      m ? m.elevAngle.toFixed(1) + '°' : null,
      U.fmtTime(t) + ' (' + U.ago(t) + ')'
    ].filter(Boolean);
    const mb = (meta.bytes / 1048576).toFixed(1);
    const tot = meta.totalBytes ? ' of ' + (meta.totalBytes / 1048576).toFixed(1) + ' MB' : ' MB';
    setStatus(parts.join(' · ') + ' · read ' + mb + tot, 'ok');
    const rt = $('radar-time');
    if (rt) rt.textContent = U.fmtTime(t) + ' · LEVEL II';
    const rf = $('radar-frames');
    if (rf) rf.textContent = (meta.icao || '') + ' ' + (R.PRODUCTS[moment].label || '').toUpperCase();
    const info = $('l2-detail');
    if (info && m) info.textContent = m.nRad + ' radials · ' + m.ng + ' gates @ ' + m.gateM + ' m · ' + Math.round(m.rangeKm * 0.621371) + ' mi range';
  }

  async function checkLatest(force) {
    if (!active || !site) return;
    const myGen = ++gen;
    busyGen = myGen;
    const name = site.name;
    if (!loadedKey) setProgress(2, 'Finding newest ' + name + ' Level II volume…');
    try {
      const res = await call('latest', { site: name });
      if (!active || myGen !== gen) return;
      if (!res.key) {
        hideProgress();
        setStatus('No Level II volumes found for ' + name + ' in the last day.', 'err');
        return;
      }
      if (res.key === loadedKey && !force) {
        hideProgress();
        updateMetaStatus();
        return;
      }
      setProgress(4, 'Streaming ' + res.key.split('/').pop() + '…');
      const loaded = await call('load', { key: res.key });
      if (!active || myGen !== gen) return;
      meta = loaded.meta;
      loadedKey = res.key;
      hideProgress();
      updateMetaStatus();
      requestRender();
    } catch (err) {
      if (err.name === 'AbortError' || myGen !== gen) return;
      hideProgress();
      setStatus('Level II unavailable: ' + err.message, 'err');
    } finally {
      if (busyGen === myGen) busyGen = -1;
    }
  }

  function activate(station) {
    const stationName = station ? String(station.name || station.id || '').toUpperCase() : '';
    const sameStation = active && site && site.name === stationName;
    if (sameStation) return;
    const wasActive = active;
    active = true;
    U.pane('l2Pane', 260, false);
    if (!wasActive) bindMap();
    site = station ? { id: station.id, name: stationName, label: station.label, tdwr: !!station.tdwr } : null;
    meta = null;
    loadedKey = null;
    removeOverlay();
    stationLabel();
    syncMomentButtons();
    drawLegend();
    if (!site || site.tdwr || !/^K[A-Z]{3}$/.test(site.name)) {
      setStatus('Level II covers WSR-88D sites (K***). Pick a NEXRAD station marker.', 'err');
      return;
    }
    checkLatest(true);
  }

  function deactivate() {
    if (!active) return;
    active = false;
    gen++;
    unbindMap();
    removeOverlay();
    hideReadout();
    hideProgress();
    clearTimeout(moveTimer);
    if (worker) {
      worker.terminate();
      worker = null;
    }
    pending.forEach(p => { const e = new Error('aborted'); e.name = 'AbortError'; p.reject(e); });
    pending.clear();
    meta = null;
    loadedKey = null;
    site = null;
    renderInFlight = false;
    renderDirty = false;
  }

  function refresh(force) {
    if (!active || busyGen !== -1) return;
    checkLatest(!!force);
  }

  function setMoment(m) {
    if (!MOMENTS.includes(m)) return;
    moment = m;
    U.store.set('l2.moment', m);
    syncMomentButtons();
    drawLegend();
    hideReadout();
    if (meta) {
      updateMetaStatus();
      requestRender();
    }
  }

  // Controls
  document.querySelectorAll('#l2-moment-row [data-val]').forEach(btn => {
    btn.addEventListener('click', () => setMoment(btn.getAttribute('data-val')));
  });
  $('l2-reload')?.addEventListener('click', () => { if (active) { busyGen = -1; checkLatest(!loadedKey); } });
  syncMomentButtons();

  AWX.level2 = { activate, deactivate, refresh, setMoment, isActive: () => active };
})();
