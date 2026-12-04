/*
 * wind.js — animated surface wind (10 m) and jet stream (250 mb) particles.
 * Default data: GFS/HRRR blend from Open-Meteo sampled on a grid over the current view.
 * Set WX_CONFIG.windDataUrl (e.g. '/data/wind-{level}.json' on the Pi) to use a
 * pre-built leaflet-velocity JSON file instead.
 */
(function () {
  'use strict';

  const AW = window.AW;
  const AWX = window.AWX;
  const U = AWX && AWX.util;
  if (!AW || !AW.map || !U) return;
  const map = AW.map;
  const $ = id => document.getElementById(id);

  const LV_VERSION = '2.1.4';
  const LV_JS = 'https://cdn.jsdelivr.net/npm/leaflet-velocity@' + LV_VERSION + '/dist/leaflet-velocity.min.js';
  const LV_CSS = 'https://cdn.jsdelivr.net/npm/leaflet-velocity@' + LV_VERSION + '/dist/leaflet-velocity.min.css';
  const OPEN_METEO = 'https://api.open-meteo.com/v1/gfs';
  const MAX_POINTS = 180;
  const MIN_FETCH_GAP_MS = 20000;

  const LEVELS = {
    surface: {
      label: 'Surface wind (10 m)',
      speedVar: 'wind_speed_10m', dirVar: 'wind_direction_10m',
      maxVelocity: 18, velocityScale: 0.012, particleMultiplier: 1 / 220, lineWidth: 1.6,
      colors: ['#4fc3f7', '#4dd0e1', '#81c784', '#d4e157', '#ffd54f', '#ffb74d', '#ff8a65', '#ef5350', '#e040fb'],
      legend: ['0', '9', '18', '27', '35+ kt']
    },
    jet: {
      label: 'Jet stream (250 mb)',
      speedVar: 'wind_speed_250hPa', dirVar: 'wind_direction_250hPa',
      maxVelocity: 75, velocityScale: 0.0035, particleMultiplier: 1 / 160, lineWidth: 2,
      colors: ['#5c6bc0', '#42a5f5', '#26c6da', '#66bb6a', '#d4e157', '#ffca28', '#ff7043', '#ec407a', '#ffffff'],
      legend: ['0', '37', '73', '110', '146+ kt']
    }
  };

  let active = false;
  let level = LEVELS[U.store.get('wind.level', 'surface')] ? U.store.get('wind.level', 'surface') : 'surface';
  let vLayer = null;
  let grid = null;
  let lastFetchAt = 0;
  let moveTimer = null;
  let controller = null;

  function status(t, k) { U.setStatus($('wind-status'), t, k); }

  function drawLegend() {
    const L2 = LEVELS[level];
    const n = L2.colors.length - 1;
    U.drawGradientLegend($('wind-legend'), L2.colors.map((c, i) => [i / n, c]), L2.legend);
    document.querySelectorAll('#wind-level-row [data-val]').forEach(b => b.classList.toggle('on', b.getAttribute('data-val') === level));
  }

  async function ensurePlugin() {
    if (L.velocityLayer) return;
    U.loadCss(LV_CSS);
    await U.loadScript(LV_JS);
    if (!L.velocityLayer) throw new Error('leaflet-velocity did not load');
  }

  function viewGrid() {
    const b = map.getBounds().pad(0.3);
    const north = Math.min(75, b.getNorth()), south = Math.max(-60, b.getSouth());
    let west = b.getWest(), east = b.getEast();
    if (east - west > 160) { const c = (east + west) / 2; west = c - 80; east = c + 80; }
    const aspect = Math.max(0.25, Math.min(4, (east - west) / Math.max(0.5, north - south)));
    let nx = Math.max(4, Math.round(Math.sqrt(MAX_POINTS * aspect)));
    let ny = Math.max(4, Math.floor(MAX_POINTS / nx));
    let dx = (east - west) / (nx - 1);
    let dy = (north - south) / (ny - 1);
    const minStep = 0.12;
    if (dx < minStep) { nx = Math.max(4, Math.floor((east - west) / minStep) + 1); dx = (east - west) / (nx - 1); }
    if (dy < minStep) { ny = Math.max(4, Math.floor((north - south) / minStep) + 1); dy = (north - south) / (ny - 1); }
    return { north, south, west, east, nx, ny, dx, dy };
  }

  function covers(g) {
    if (!g) return false;
    const b = map.getBounds();
    const zoomOk = Math.abs((g.zoom || 0) - map.getZoom()) < 2;
    return zoomOk && b.getNorth() <= g.north && b.getSouth() >= g.south && b.getWest() >= g.west && b.getEast() <= g.east;
  }

  async function fetchOpenMeteo(g, signal) {
    const lats = [], lons = [];
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        lats.push((g.north - j * g.dy).toFixed(3));
        lons.push((g.west + i * g.dx).toFixed(3));
      }
    }
    const vars = [LEVELS.surface.speedVar, LEVELS.surface.dirVar, LEVELS.jet.speedVar, LEVELS.jet.dirVar].join(',');
    const url = OPEN_METEO + '?latitude=' + lats.join(',') + '&longitude=' + lons.join(',') +
      '&hourly=' + vars + '&wind_speed_unit=ms&forecast_days=1&timezone=GMT';
    const json = await U.fetchJSON(url, { signal, timeout: 30000 });
    const list = Array.isArray(json) ? json : [json];
    if (list.length !== g.nx * g.ny) throw new Error('Open-Meteo returned ' + list.length + ' of ' + (g.nx * g.ny) + ' points');
    const times = (list[0].hourly && list[0].hourly.time) || [];
    const now = Date.now();
    let hi = 0, best = Infinity;
    times.forEach((t, i) => { const d = Math.abs(Date.parse(t + 'Z') - now); if (d < best) { best = d; hi = i; } });
    const out = { time: Date.parse((times[hi] || '') + 'Z'), levels: {} };
    for (const key of Object.keys(LEVELS)) {
      const lv = LEVELS[key];
      const u = new Array(list.length), v = new Array(list.length);
      let max = 0;
      list.forEach((pt, k) => {
        const s = pt.hourly && pt.hourly[lv.speedVar] ? pt.hourly[lv.speedVar][hi] : null;
        const d = pt.hourly && pt.hourly[lv.dirVar] ? pt.hourly[lv.dirVar][hi] : null;
        if (s == null || d == null) { u[k] = 0; v[k] = 0; return; }
        const r = d * Math.PI / 180;
        u[k] = -s * Math.sin(r);
        v[k] = -s * Math.cos(r);
        if (s > max) max = s;
      });
      out.levels[key] = { u, v, max };
    }
    return out;
  }

  function velocityData(g, lv) {
    const header = {
      parameterCategory: 2, parameterNumber: 2,
      lo1: g.west, la1: g.north, lo2: g.east, la2: g.south,
      dx: g.dx, dy: g.dy, nx: g.nx, ny: g.ny,
      refTime: new Date(g.time || Date.now()).toISOString(), forecastTime: 0
    };
    return [
      { header: Object.assign({}, header, { parameterNumber: 2 }), data: lv.u },
      { header: Object.assign({}, header, { parameterNumber: 3 }), data: lv.v }
    ];
  }

  function applyLayer() {
    if (!active || !grid) return;
    const cfg = LEVELS[level];
    const lv = grid.levels[level];
    if (!lv) return;
    const data = grid.velocity ? grid.velocity[level] : velocityData(grid, lv);
    if (vLayer) map.removeLayer(vLayer);
    U.pane('windPane', 410, false);
    vLayer = L.velocityLayer({
      displayValues: false,
      data,
      maxVelocity: cfg.maxVelocity,
      minVelocity: 0,
      velocityScale: cfg.velocityScale,
      particleMultiplier: cfg.particleMultiplier,
      lineWidth: cfg.lineWidth,
      particleAge: 70,
      frameRate: 20,
      opacity: 0.92,
      colorScale: cfg.colors,
      paneName: 'windPane'
    });
    vLayer.addTo(map);
    const maxKt = Math.round((lv.max || 0) * 1.943844);
    status(cfg.label + ' · ' + (grid.source || 'GFS via Open-Meteo') + ' · valid ' + U.fmtTime(grid.time) +
      (maxKt ? ' · peak ' + maxKt + ' kt in view' : '') + (grid.points ? ' · ' + grid.points + ' grid pts' : ''), 'ok');
  }

  async function loadFromUrl(signal) {
    const tmpl = String(U.cfg().windDataUrl || '');
    const out = { time: Date.now(), levels: {}, velocity: {}, source: 'local wind file', north: 90, south: -90, west: -180, east: 180, zoom: map.getZoom() };
    for (const key of Object.keys(LEVELS)) {
      try {
        const data = await U.fetchJSON(tmpl.replace('{level}', key), { cache: 'no-store', signal });
        out.velocity[key] = data;
        const h = data[0] && data[0].header;
        if (h && h.refTime) out.time = Date.parse(h.refTime);
        let max = 0;
        if (data[0] && data[1]) data[0].data.forEach((u, i) => { const s = Math.hypot(u, data[1].data[i]); if (s > max) max = s; });
        out.levels[key] = { max };
      } catch (err) {
        if (err.name === 'AbortError') throw err;
      }
    }
    if (!out.levels[level]) throw new Error('no ' + level + ' file at ' + tmpl);
    return out;
  }

  async function load(force) {
    if (!active) return;
    const useFile = !!U.cfg().windDataUrl;
    if (!force && grid && (useFile || covers(grid)) && Date.now() - grid.fetchedAt < 30 * 60 * 1000) { applyLayer(); return; }
    if (!force && Date.now() - lastFetchAt < MIN_FETCH_GAP_MS) {
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => load(false), MIN_FETCH_GAP_MS - (Date.now() - lastFetchAt) + 50);
      return;
    }
    if (controller) controller.abort();
    controller = new AbortController();
    lastFetchAt = Date.now();
    status('Loading wind field…', 'busy');
    try {
      await ensurePlugin();
      let next;
      if (useFile) {
        next = await loadFromUrl(controller.signal);
      } else {
        const g = viewGrid();
        const data = await fetchOpenMeteo(g, controller.signal);
        next = Object.assign(g, data, { zoom: map.getZoom(), points: g.nx * g.ny, source: 'GFS/HRRR via Open-Meteo' });
      }
      if (!active) return;
      next.fetchedAt = Date.now();
      grid = next;
      applyLayer();
    } catch (err) {
      if (err.name === 'AbortError') return;
      status('Wind data unavailable: ' + err.message, 'err');
    }
  }

  function onMoveEnd() {
    if (!active || U.cfg().windDataUrl) return;
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => { if (!covers(grid)) load(false); }, 900);
  }

  function setActive(on) {
    active = !!on;
    U.syncToggle('ovl-btn-wind', 'ovl-wind-block', active);
    if (active) {
      drawLegend();
      map.on('moveend', onMoveEnd);
      load(false);
    } else {
      map.off('moveend', onMoveEnd);
      clearTimeout(moveTimer);
      if (controller) controller.abort();
      if (vLayer) { map.removeLayer(vLayer); vLayer = null; }
    }
  }

  function refresh(force) {
    if (!active) return;
    if (force || (grid && Date.now() - grid.fetchedAt > 30 * 60 * 1000)) load(true);
  }

  $('ovl-btn-wind')?.addEventListener('click', () => setActive(!active));
  document.querySelectorAll('#wind-level-row [data-val]').forEach(b => b.addEventListener('click', () => {
    level = LEVELS[b.getAttribute('data-val')] ? b.getAttribute('data-val') : 'surface';
    U.store.set('wind.level', level);
    drawLegend();
    if (active) applyLayer();
  }));

  const mod = { id: 'wind', isActive: () => active, refresh, setActive };
  AWX.registerOverlay(mod);
  AWX.wind = mod;
})();
