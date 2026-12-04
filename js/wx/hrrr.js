/*
 * hrrr.js — FUTURE radar mode.
 * HRRR simulated reflectivity (REFD) or precip-type reflectivity (REFP) tiles from the
 * Iowa Environmental Mesonet TMS, stepped hourly from F+0 to F+18.
 */
(function () {
  'use strict';

  const AW = window.AW;
  const AWX = window.AWX;
  const U = AWX && AWX.util;
  if (!AW || !AW.map || !U) return;
  const map = AW.map;

  const IEM = 'https://mesonet.agron.iastate.edu';
  const FRAMES = [];
  for (let m = 0; m <= 1080; m += 60) FRAMES.push(m);
  const PLAY_MS = 750;
  const RUN_CHECK_MS = 10 * 60 * 1000;

  let active = false;
  let product = U.store.get('hrrr.product', 'REFD') === 'REFP' ? 'REFP' : 'REFD';
  let runId = null;
  let initMs = null;
  let frameIdx = 0;
  let layers = new Map();
  let playing = false;
  let playTimer = null;
  let lastRunCheck = 0;
  let buildGen = 0;

  const $ = id => document.getElementById(id);

  function setStatus(text, kind) { U.setStatus($('hrrr-status'), text, kind); }

  function pad(n, w) { return String(n).padStart(w || 2, '0'); }

  async function fetchRun() {
    try {
      const json = await U.fetchJSON(IEM + '/data/gis/images/4326/hrrr/' + product.toLowerCase() + '_1080.json', { cache: 'no-store', timeout: 12000 });
      const iso = json.model_init_utc || json.model_init || json.init_utc;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) throw new Error('missing model_init_utc');
      const d = new Date(ms);
      const id = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes());
      return { id, ms };
    } catch (err) {
      console.warn('HRRR run lookup failed; using IEM "latest" alias.', err);
      return { id: '0', ms: null };
    }
  }

  function tileUrl(fmin) {
    // Stable run ids can use the long-cache endpoint; the "0" alias must use the short-cache one.
    const cache = runId === '0' ? 'cache' : 'c';
    return IEM + '/' + cache + '/tile.py/1.0.0/hrrr::' + product + '-F' + pad(fmin, 4) + '-' + runId + '/{z}/{x}/{y}.png';
  }

  function layerFor(i) {
    let layer = layers.get(i);
    if (!layer) {
      layer = L.tileLayer(tileUrl(FRAMES[i]), {
        pane: 'hrrrPane',
        opacity: 0,
        maxNativeZoom: 10,
        maxZoom: 20,
        updateWhenIdle: true,
        updateWhenZooming: false,
        keepBuffer: 1,
        className: 'hrrr-tile',
        attribution: 'HRRR via Iowa Environmental Mesonet'
      });
      layers.set(i, layer);
    }
    return layer;
  }

  function clearLayers() {
    layers.forEach(l => { if (map.hasLayer(l)) map.removeLayer(l); });
    layers = new Map();
  }

  function frameLabel(i) {
    const fmin = FRAMES[i];
    const h = fmin / 60;
    const valid = initMs != null ? U.fmtTime(initMs + fmin * 60000, true) : 'F+' + h + 'h';
    return { short: 'F+' + pad(h) + 'h', valid };
  }

  function updateLabels() {
    const lab = frameLabel(frameIdx);
    const el = $('hrrr-label');
    if (el) el.textContent = lab.short + ' · ' + lab.valid;
    const slider = $('hrrr-slider');
    if (slider && Number(slider.value) !== frameIdx) slider.value = String(frameIdx);
    const run = $('hrrr-run');
    if (run) {
      run.textContent = initMs != null
        ? 'HRRR ' + pad(new Date(initMs).getUTCHours()) + 'Z run · issued ' + U.ago(initMs)
        : 'HRRR latest run (time unknown)';
    }
    const rt = $('radar-time');
    if (rt) rt.textContent = (initMs != null ? 'VALID ' + lab.valid : lab.short) + ' · FUTURE';
    const rf = $('radar-frames');
    if (rf) rf.textContent = product === 'REFP' ? 'HRRR P-TYPE' : 'HRRR REFL';
  }

  function show(i) {
    if (!active) return;
    frameIdx = Math.max(0, Math.min(FRAMES.length - 1, i));
    const current = layerFor(frameIdx);
    if (!map.hasLayer(current)) current.addTo(map);
    current.setOpacity(0.8);
    layers.forEach((l, idx) => {
      if (idx === frameIdx) return;
      if (!playing && idx !== (frameIdx + 1) % FRAMES.length && map.hasLayer(l)) map.removeLayer(l);
      else l.setOpacity(0);
    });
    if (!playing) {
      const next = layerFor((frameIdx + 1) % FRAMES.length);
      if (!map.hasLayer(next)) { next.setOpacity(0); next.addTo(map); }
    }
    updateLabels();
  }

  function waitForLoad(layer, ms) {
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (done) return; done = true; layer.off('load', finish); resolve(); };
      layer.on('load', finish);
      setTimeout(finish, ms);
    });
  }

  async function play() {
    if (!active || playing) return;
    const myGen = buildGen;
    const btn = $('hrrr-play');
    if (btn) btn.textContent = 'LOADING…';
    const wrap = $('hrrr-progress');
    const bar = $('hrrr-progress-bar');
    if (wrap) wrap.classList.add('active');
    let loaded = 0;
    await Promise.all(FRAMES.map((_, i) => {
      const l = layerFor(i);
      if (!map.hasLayer(l)) { l.setOpacity(i === frameIdx ? 0.8 : 0); l.addTo(map); }
      return waitForLoad(l, 6000).then(() => {
        loaded++;
        if (bar) bar.style.width = Math.round((loaded / FRAMES.length) * 100) + '%';
      });
    }));
    if (wrap) wrap.classList.remove('active');
    if (!active || myGen !== buildGen) return;
    playing = true;
    if (btn) btn.textContent = '❚❚ PAUSE';
    let i = frameIdx;
    playTimer = setInterval(() => {
      i = (i + 1) % FRAMES.length;
      show(i);
    }, PLAY_MS);
  }

  function pause() {
    playing = false;
    clearInterval(playTimer);
    playTimer = null;
    const btn = $('hrrr-play');
    if (btn) btn.textContent = '▶ PLAY';
    if (active && runId) show(frameIdx);
  }

  async function build(keepFrame) {
    const myGen = ++buildGen;
    U.pane('hrrrPane', 255, false);
    runId = null;
    pause();
    clearLayers();
    setStatus('Checking newest HRRR run…', 'busy');
    const run = await fetchRun();
    if (!active || myGen !== buildGen) return;
    runId = run.id;
    initMs = run.ms;
    lastRunCheck = Date.now();
    if (!keepFrame) frameIdx = 0;
    show(frameIdx);
    setStatus((product === 'REFP' ? 'Precip-type reflectivity' : 'Simulated reflectivity (1 km AGL)') + ' · hourly F+0 to F+18', 'ok');
  }

  function activate() {
    if (active) return;
    active = true;
    syncProductButtons();
    build(false);
  }

  function deactivate() {
    if (!active) return;
    active = false;
    buildGen++;
    pause();
    clearLayers();
    const wrap = $('hrrr-progress');
    if (wrap) wrap.classList.remove('active');
  }

  async function refresh(force) {
    if (!active) return;
    if (!force && Date.now() - lastRunCheck < RUN_CHECK_MS) { updateLabels(); return; }
    lastRunCheck = Date.now();
    const run = await fetchRun();
    if (!active) return;
    if (run.id !== runId || force) build(true);
    else updateLabels();
  }

  function setProduct(p) {
    product = p === 'REFP' ? 'REFP' : 'REFD';
    U.store.set('hrrr.product', product);
    syncProductButtons();
    if (active) build(true);
  }

  function syncProductButtons() {
    document.querySelectorAll('#hrrr-product-row [data-val]').forEach(b => b.classList.toggle('on', b.getAttribute('data-val') === product));
  }

  $('hrrr-play')?.addEventListener('click', () => { if (playing) pause(); else play(); });
  $('hrrr-slider')?.addEventListener('input', e => {
    if (playing) pause();
    show(Number(e.target.value) || 0);
  });
  document.querySelectorAll('#hrrr-product-row [data-val]').forEach(b => b.addEventListener('click', () => setProduct(b.getAttribute('data-val'))));
  const slider = $('hrrr-slider');
  if (slider) { slider.min = '0'; slider.max = String(FRAMES.length - 1); slider.step = '1'; slider.value = '0'; }
  syncProductButtons();

  AWX.hrrr = { activate, deactivate, refresh, setProduct, isActive: () => active };
})();
