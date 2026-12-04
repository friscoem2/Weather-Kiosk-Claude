/*
 * AW Weather — native river/flood gauge hydrograph
 *
 * Replaces the water.noaa.gov iframe with a chart drawn from the NWPS API:
 *   GET https://api.water.noaa.gov/nwps/v1/gauges/{lid}            metadata, flood categories, impacts, crests
 *   GET https://api.water.noaa.gov/nwps/v1/gauges/{lid}/stageflow  ~30 days observed + official forecast
 *
 * Request order: NWPS directly → WX_CONFIG.proxyBase + '/nwps/…' (Pi /api or the Worker) when the
 * browser blocks the direct call → NWPS's static hydrograph PNG (an <img>, so CORS never applies).
 *
 * Exposes AWX.hydrograph = { open(propsOrLid), close(), isOpen(), refresh() }.
 */
(function () {
  'use strict';

  const AWX = window.AWX = window.AWX || {};
  const U = AWX.util;
  const NWPS = 'https://api.water.noaa.gov/nwps/v1';
  const TZ = 'America/Chicago';
  const DAY = 86400000;
  const REFRESH_MS = 10 * 60 * 1000;
  const CACHE_MS = 4 * 60 * 1000;
  const SURFACE = '#070c14';

  // Line colors validated with the dataviz palette checker against the panel surface
  // (dark mode, adjacent CVD ΔE 17.1, normal-vision ΔE 17.9). Both sit clear of the
  // flood-category hues below; the forecast is also dashed and named in the legend.
  const SERIES = {
    obs: { label: 'Observed', color: '#338ced' },
    fcst: { label: 'Forecast', color: '#1fae9a' }
  };
  // NWS flood-category colors, matching the gauge dots on the map.
  const CATS = [
    { key: 'action', label: 'Action', color: '#ffea00' },
    { key: 'minor', label: 'Minor', color: '#ff9900' },
    { key: 'moderate', label: 'Moderate', color: '#ff3333' },
    { key: 'major', label: 'Major', color: '#cc33ff' }
  ];
  const STATUS = {
    major: ['Major flooding', '#cc33ff'],
    moderate: ['Moderate flooding', '#ff3333'],
    minor: ['Minor flooding', '#ff9900'],
    action: ['Near flood stage (action)', '#ffea00'],
    no_flooding: ['No flooding', '#00e676'],
    not_defined: ['Flood stages not defined', '#72afe9'],
    low_threshold: ['Below low-water threshold', '#906320'],
    obs_not_current: ['Observation not current', '#bdbebb'],
    fcst_not_current: ['No current forecast', '#bdbebb'],
    out_of_service: ['Out of service', '#8a8f94']
  };

  const fmtHour = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' });
  const fmtDay = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'numeric', day: 'numeric' });
  const fmtStamp = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const fmtDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

  const st = {
    lid: null, props: null, data: null, error: null, loading: false, gen: 0,
    measure: 'p',
    range: Number(U.store.get('hydro.range', 3)) || 3,
    scale: U.store.get('hydro.scale', 'flood') === 'fit' ? 'fit' : 'flood',
    view: 'chart',
    geom: null, hoverIdx: -1, preferProxy: false, timer: null, history: []
  };
  const cache = new Map();
  let els = null;

  // ── helpers ────────────────────────────────────────────────────────────────
  const esc = U.esc;
  const num = v => { const n = Number(v); return Number.isFinite(n) && n > -900 ? n : null; };

  // Up to 2 decimals below 100, 1 below 1,000, whole numbers above; trailing zeros dropped.
  function fmtVal(v, units, maxDec) {
    if (v == null) return '—';
    const a = Math.abs(v);
    const dec = maxDec != null ? maxDec : a < 100 ? 2 : a < 1000 ? 1 : 0;
    const s = Number(v.toFixed(dec)).toLocaleString('en-US', { maximumFractionDigits: dec });
    return units ? s + ' ' + units : s;
  }
  function stamp(ms) { return Number.isFinite(ms) ? fmtStamp.format(ms).replace(',', '') : '—'; }
  function dayLabel(ms) { return fmtDay.format(ms).replace(',', ''); }
  function localHour(ms) { return Number(fmtHour.format(ms)) % 24; }

  function unitFactor(from, to) {
    const f = String(from || '').toLowerCase(), t = String(to || '').toLowerCase();
    if (f === t || !f || !t) return 1;
    if (f === 'cfs' && t === 'kcfs') return 0.001;
    if (f === 'kcfs' && t === 'cfs') return 1000;
    return 1;
  }

  function niceStep(span, count) {
    const raw = span / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / mag;
    return (n >= 7.5 ? 10 : n >= 3.5 ? 5 : n >= 1.5 ? 2 : 1) * mag;
  }

  function nearestIdx(arr, t) {
    if (!arr.length) return -1;
    let lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (arr[mid].t < t) lo = mid; else hi = mid; }
    return Math.abs(arr[lo].t - t) <= Math.abs(arr[hi].t - t) ? lo : hi;
  }

  // ── data ───────────────────────────────────────────────────────────────────
  async function getJSON(path) {
    const pb = U.proxyBase();
    const viaProxy = () => U.fetchJSON(pb + '/nwps' + path, { timeout: 25000 });
    if (st.preferProxy && pb) return viaProxy();
    try {
      return await U.fetchJSON(NWPS + path, { timeout: 25000 });
    } catch (err) {
      const blocked = err instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(err.message || '');
      if (blocked && pb) { st.preferProxy = true; return viaProxy(); }
      if (blocked) err.blocked = true;
      throw err;
    }
  }

  function series(block) {
    if (!block || !Array.isArray(block.data)) return [];
    return block.data
      .map(d => ({ t: Date.parse(d.validTime), p: num(d.primary), s: num(d.secondary) }))
      .filter(d => Number.isFinite(d.t) && (d.p != null || d.s != null))
      .sort((a, b) => a.t - b.t);
  }

  function normalize(lid, meta, sf) {
    meta = meta || {};
    sf = sf || {};
    const o = sf.observed || {}, f = sf.forecast || {};
    const m = {
      p: { name: o.primaryName || f.primaryName || 'Stage', units: o.primaryUnits || f.primaryUnits || '' },
      s: { name: o.secondaryName || f.secondaryName || 'Flow', units: o.secondaryUnits || f.secondaryUnits || '' }
    };
    const obs = series(o);
    const fcst = series(f);
    // Forecast blocks can report flow in different units than the observations.
    ['p', 's'].forEach(k => {
      const unitKey = k === 'p' ? 'primaryUnits' : 'secondaryUnits';
      const fac = unitFactor(f[unitKey], m[k].units);
      if (fac !== 1) fcst.forEach(d => { if (d[k] != null) d[k] *= fac; });
    });
    m.p.has = obs.some(d => d.p != null) || fcst.some(d => d.p != null);
    m.s.has = obs.some(d => d.s != null) || fcst.some(d => d.s != null);

    const flood = meta.flood || {};
    function thresholds(k) {
      const isFlow = /flow/i.test(m[k].name);
      const fac = unitFactor(isFlow ? flood.flowUnits : flood.stageUnits, m[k].units);
      const cats = flood.categories || {};
      return CATS.map(c => {
        const raw = cats[c.key] && num(isFlow ? cats[c.key].flow : cats[c.key].stage);
        return raw == null ? null : Object.assign({}, c, { v: raw * fac });
      }).filter(Boolean).sort((a, b) => a.v - b.v);
    }

    const crests = flood.crests || {};
    const historic = (crests.historic || []).filter(c => num(c.stage) != null);
    const record = historic.reduce((best, c) => (!best || c.stage > best.stage ? c : best), null);
    const recent = (crests.recent || []).filter(c => num(c.stage) != null)
      .sort((a, b) => Date.parse(b.occurredTime) - Date.parse(a.occurredTime))[0] || null;

    return {
      lid: (meta.lid || lid).toUpperCase(),
      name: meta.name || '',
      county: meta.county || '',
      state: meta.state && meta.state.abbreviation || '',
      wfo: meta.wfo && meta.wfo.abbreviation || '',
      status: meta.status || {},
      obs, fcst, m,
      thr: { p: thresholds('p'), s: thresholds('s') },
      impacts: (flood.impacts || []).map(i => ({ v: num(i.stage), text: i.statement || '' })).filter(i => i.v != null).sort((a, b) => a.v - b.v),
      record, recent,
      fcstIssued: Date.parse(f.issuedTime) > 0 ? Date.parse(f.issuedTime) : NaN,
      reliability: meta.forecastReliability || '',
      upstream: meta.upstreamLid || '',
      downstream: meta.downstreamLid || '',
      image: meta.images && meta.images.hydrograph && meta.images.hydrograph.default || '',
      inService: !(meta.inService && meta.inService.enabled === false),
      serviceMsg: meta.inService && meta.inService.message || '',
      hasMeta: !!meta.lid,
      fetchedAt: Date.now()
    };
  }

  async function load(lid, force) {
    const c = cache.get(lid);
    if (!force && c && Date.now() - c.at < CACHE_MS) return c.data;
    const [meta, sf] = await Promise.allSettled([getJSON('/gauges/' + lid), getJSON('/gauges/' + lid + '/stageflow')]);
    if (sf.status === 'rejected') {
      const err = sf.reason || new Error('Request failed');
      err.meta = meta.status === 'fulfilled' ? meta.value : null;
      throw err;
    }
    const data = normalize(lid, meta.status === 'fulfilled' ? meta.value : null, sf.value);
    cache.set(lid, { at: Date.now(), data });
    if (cache.size > 30) cache.delete(cache.keys().next().value);
    return data;
  }

  // ── panel shell ────────────────────────────────────────────────────────────
  function ensureEls() {
    if (els) return els;
    const panel = document.getElementById('river-panel');
    const body = document.getElementById('river-panel-body');
    if (!panel || !body) return null;
    body.innerHTML = `
      <div class="hg">
        <div class="hg-sub" id="hg-sub"></div>
        <div class="hg-tiles" id="hg-tiles"></div>
        <div class="hg-controls" role="toolbar" aria-label="Hydrograph options">
          <div class="hg-seg" data-ctl="measure"><button type="button" data-val="p">STAGE</button><button type="button" data-val="s">FLOW</button></div>
          <div class="hg-seg" data-ctl="range"><button type="button" data-val="3">3D</button><button type="button" data-val="7">7D</button><button type="button" data-val="30">30D</button></div>
          <div class="hg-seg" data-ctl="scale" title="Flood scale keeps the next flood stage in view; Fit zooms to the data"><button type="button" data-val="flood">FLOOD</button><button type="button" data-val="fit">FIT</button></div>
          <div class="hg-seg" data-ctl="view"><button type="button" data-val="chart">CHART</button><button type="button" data-val="table">TABLE</button></div>
        </div>
        <div class="hg-legend" id="hg-legend">
          <span><i class="hg-key" style="background:${SERIES.obs.color}"></i>Observed</span>
          <span><i class="hg-key dashed" style="color:${SERIES.fcst.color}"></i>Forecast</span>
          <span class="hg-legend-note" id="hg-legend-note"></span>
        </div>
        <div class="hg-chart" id="hg-chart" tabindex="0" role="img">
          <div class="hg-svg" id="hg-svg"></div>
          <div class="hg-tip" id="hg-tip" hidden></div>
        </div>
        <div class="hg-table" id="hg-table" hidden></div>
        <div class="hg-notes" id="hg-notes"></div>
        <div class="hg-foot">
          <span class="hg-status" id="hg-status"></span>
          <span class="hg-actions">
            <button type="button" class="hg-link" data-hg-action="back" id="hg-back" hidden>← BACK</button>
            <button type="button" class="hg-link" data-hg-action="refresh">⟳ REFRESH</button>
            <a class="hg-link" id="hg-ext" target="_blank" rel="noopener">WATER.NOAA.GOV ↗</a>
          </span>
        </div>
        <div class="hg-nav" id="hg-nav"></div>
      </div>`;
    els = {
      panel, body,
      title: document.getElementById('river-panel-title'),
      sub: body.querySelector('#hg-sub'),
      tiles: body.querySelector('#hg-tiles'),
      legendNote: body.querySelector('#hg-legend-note'),
      chart: body.querySelector('#hg-chart'),
      svg: body.querySelector('#hg-svg'),
      tip: body.querySelector('#hg-tip'),
      table: body.querySelector('#hg-table'),
      notes: body.querySelector('#hg-notes'),
      status: body.querySelector('#hg-status'),
      ext: body.querySelector('#hg-ext'),
      back: body.querySelector('#hg-back'),
      nav: body.querySelector('#hg-nav'),
      segs: Array.from(body.querySelectorAll('.hg-seg'))
    };
    body.addEventListener('click', onClick);
    els.chart.addEventListener('pointermove', onPointer);
    els.chart.addEventListener('pointerdown', onPointer);
    els.chart.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') setHover(-1); });
    els.chart.addEventListener('keydown', onKey);
    els.chart.addEventListener('focus', () => { if (st.hoverIdx < 0 && st.geom) setHover(st.geom.lastObsIdx >= 0 ? st.geom.lastObsIdx : st.geom.points.length - 1); });
    els.chart.addEventListener('blur', () => setHover(-1));
    if (window.ResizeObserver) {
      let w = 0;
      new ResizeObserver(entries => {
        const nw = Math.round(entries[0].contentRect.width);
        if (nw && nw !== w) { w = nw; if (isOpen() && st.view === 'chart') renderChart(); }
      }).observe(els.chart);
    }
    return els;
  }

  function syncSegs() {
    const d = st.data;
    els.segs.forEach(seg => {
      const ctl = seg.getAttribute('data-ctl');
      const val = String(st[ctl]);
      seg.querySelectorAll('button').forEach(b => {
        const v = b.getAttribute('data-val');
        b.classList.toggle('on', v === val);
        if (ctl === 'measure') {
          const m = d && d.m[v];
          b.disabled = !d || !m || !m.has;
          if (m && m.name) b.textContent = m.name.toUpperCase();
        }
      });
    });
  }

  function onClick(e) {
    const btn = e.target.closest('button, a');
    if (!btn || !els.body.contains(btn)) return;
    const seg = btn.closest('.hg-seg');
    if (seg && btn.hasAttribute('data-val')) {
      if (btn.disabled) return;
      const ctl = seg.getAttribute('data-ctl');
      const v = btn.getAttribute('data-val');
      st[ctl] = ctl === 'range' ? Number(v) : v;
      if (ctl === 'range') U.store.set('hydro.range', st.range);
      if (ctl === 'scale') U.store.set('hydro.scale', st.scale);
      st.hoverIdx = -1;
      renderAll();
      return;
    }
    const action = btn.getAttribute('data-hg-action');
    if (action === 'refresh') { fetchAndRender(true); return; }
    if (action === 'back') { const prev = st.history.pop(); if (prev) open(prev, { fromHistory: true }); return; }
    const lid = btn.getAttribute('data-hg-lid');
    if (lid) { if (st.lid) st.history.push(st.lid); open(lid, { fromHistory: true }); }
  }

  // ── rendering ──────────────────────────────────────────────────────────────
  function statusChip(cat) {
    const s = STATUS[String(cat || '').toLowerCase()];
    if (!s) return '';
    return `<span class="hg-chip"><i style="background:${s[1]}"></i>${esc(s[0])}</span>`;
  }

  function renderHeader() {
    const d = st.data, p = st.props || {};
    els.title.textContent = 'GAUGE ' + (st.lid || '');
    const name = d && d.name || p.location || '';
    const where = d ? [d.county ? d.county + ' Co.' : '', d.state].filter(Boolean).join(', ') : (p.waterbody || '');
    els.sub.textContent = [name, where, d && d.wfo ? 'NWS ' + d.wfo : ''].filter(Boolean).join(' · ');
    els.ext.href = 'https://water.noaa.gov/gauges/' + encodeURIComponent(String(st.lid || '').toLowerCase());
    els.back.hidden = !st.history.length;
  }

  function renderTiles() {
    const d = st.data, p = st.props || {};
    const k = st.measure, alt = k === 'p' ? 's' : 'p';
    let html = '';
    if (d) {
      const m = d.m[k], ma = d.m[alt];
      const last = [...d.obs].reverse().find(x => x[k] != null);
      const so = d.status.observed || {};
      html += `<div class="hg-tile"><div class="hg-tl">Observed</div>
        <div class="hg-tv">${last ? esc(fmtVal(last[k])) + ` <span>${esc(m.units)}</span>` : '—'}</div>
        <div class="hg-ts">${last ? (last[alt] != null ? esc(fmtVal(last[alt], ma.units)) + ' · ' : '') + esc(U.fmtTime(last.t)) + ' (' + esc(U.ago(last.t)) + ')' : 'No recent data'}</div>
        ${statusChip(so.floodCategory)}</div>`;

      const fc = d.fcst.filter(x => x[k] != null);
      if (fc.length) {
        const crest = fc.reduce((a, b) => (b[k] > a[k] ? b : a));
        const fs = d.status.forecast || {};
        html += `<div class="hg-tile"><div class="hg-tl">Forecast crest</div>
          <div class="hg-tv">${esc(fmtVal(crest[k]))} <span>${esc(m.units)}</span></div>
          <div class="hg-ts">${esc(stamp(crest.t))}</div>
          ${statusChip(fs.floodCategory)}</div>`;
      } else {
        html += `<div class="hg-tile"><div class="hg-tl">Forecast</div><div class="hg-tv dim">None</div>
          <div class="hg-ts">No official forecast is issued right now</div></div>`;
      }

      const thr = d.thr[k];
      const minor = thr.find(t => t.key === 'minor') || thr[0];
      if (minor && last && last[k] != null) {
        const diff = minor.v - last[k];
        html += `<div class="hg-tile"><div class="hg-tl">${esc(minor.label)} flood ${esc(m.name.toLowerCase())}</div>
          <div class="hg-tv">${esc(fmtVal(minor.v))} <span>${esc(m.units)}</span></div>
          <div class="hg-ts">${diff > 0 ? esc(fmtVal(diff, m.units)) + ' below' : esc(fmtVal(-diff, m.units)) + ' above'}</div></div>`;
      } else {
        html += `<div class="hg-tile"><div class="hg-tl">Flood ${esc(m.name.toLowerCase())}</div><div class="hg-tv dim">—</div>
          <div class="hg-ts">No ${esc(m.name.toLowerCase())} flood categories defined</div></div>`;
      }
    } else {
      // Map-layer attributes are available instantly while the API loads.
      html += `<div class="hg-tile"><div class="hg-tl">Observed</div>
        <div class="hg-tv">${p.observed != null && p.observed !== '' ? esc(p.observed) + ` <span>${esc(p.units || '')}</span>` : '—'}</div>
        <div class="hg-ts">${esc(p.waterbody || '')}</div>${statusChip(p.status)}</div>`;
    }
    els.tiles.innerHTML = html;
  }

  function computeView() {
    const d = st.data, k = st.measure;
    const now = Date.now();
    const obsAll = d.obs.filter(x => x[k] != null);
    const fcstAll = d.fcst.filter(x => x[k] != null);
    let x0 = now - st.range * DAY;
    const lastObsT = obsAll.length ? obsAll[obsAll.length - 1].t : NaN;
    if (Number.isFinite(lastObsT) && lastObsT < x0) x0 = lastObsT - st.range * DAY; // stale gauge: still show its last data
    const ends = [now, lastObsT, fcstAll.length ? fcstAll[fcstAll.length - 1].t : NaN].filter(Number.isFinite);
    let x1 = Math.max(...ends);
    x1 += (x1 - x0) * 0.015;
    const obs = obsAll.filter(x => x.t >= x0 && x.t <= x1);
    const fcst = fcstAll.filter(x => x.t >= x0 && x.t <= x1);
    return { now, x0, x1, obs, fcst };
  }

  function renderChart() {
    const d = st.data;
    if (!d) return;
    const k = st.measure, m = d.m[k];
    const v = computeView();
    const W = Math.max(280, Math.round(els.chart.clientWidth || 420));
    const H = W < 380 ? 230 : 280;
    const M = { l: 42, r: 68, t: 16, b: 24 };
    const pw = W - M.l - M.r, ph = H - M.t - M.b;

    if (!v.obs.length && !v.fcst.length) {
      st.geom = null;
      els.svg.innerHTML = `<div class="hg-empty">No ${esc(m.name.toLowerCase())} data for this gauge in the selected window.</div>`;
      els.chart.setAttribute('aria-label', 'No data');
      return;
    }

    const vals = v.obs.concat(v.fcst).map(x => x[k]);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    const thr = d.thr[k];
    if (st.scale === 'flood' && thr.length) {
      const next = thr.find(t => t.v >= hi);
      if (next) hi = next.v;
    }
    if (hi - lo < 1e-6) { const pad0 = Math.max(Math.abs(hi) * 0.05, 0.5); lo -= pad0; hi += pad0; }
    const pad = (hi - lo) * 0.08;
    let y0 = lo - pad, y1 = hi + pad;
    if (lo >= 0 && y0 < 0) y0 = 0;

    const X = t => M.l + (t - v.x0) / (v.x1 - v.x0) * pw;
    const Y = val => M.t + (1 - (val - y0) / (y1 - y0)) * ph;
    const parts = [];

    // Flood-category bands: a light wash between thresholds, a hairline at each threshold.
    thr.forEach((t, i) => {
      const top = Math.min(i + 1 < thr.length ? thr[i + 1].v : y1, y1);
      const bot = Math.max(t.v, y0);
      if (top > bot) parts.push(`<rect x="${M.l}" y="${Y(top).toFixed(1)}" width="${pw}" height="${(Y(bot) - Y(top)).toFixed(1)}" fill="${t.color}" opacity="0.09"/>`);
    });

    // Gridlines + y ticks
    const step = niceStep(y1 - y0, 5);
    const tickDec = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
    for (let yv = Math.ceil(y0 / step) * step; yv <= y1 + 1e-9; yv += step) {
      const y = Y(yv).toFixed(1);
      parts.push(`<line class="hg-grid" x1="${M.l}" x2="${M.l + pw}" y1="${y}" y2="${y}"/>`);
      parts.push(`<text class="hg-axis" x="${M.l - 6}" y="${y}" dy="0.32em" text-anchor="end">${esc(fmtVal(yv, '', tickDec))}</text>`);
    }

    // X axis: gridlines at local midnights. Short ranges label each day at the middle of its
    // visible span; longer ranges label every Nth midnight so labels stay ≥ ~58px apart.
    const pxPerDay = pw / ((v.x1 - v.x0) / DAY);
    const every = [1, 2, 3, 5, 7, 10, 14].find(n => n * pxPerDay >= 58) || 14;
    const midnights = [];
    for (let t = Math.ceil(v.x0 / 3600000) * 3600000; t <= v.x1; t += 3600000) if (localHour(t) === 0) midnights.push(t);
    midnights.forEach((t, i) => {
      if (i % every) return;
      const x = X(t).toFixed(1);
      parts.push(`<line class="hg-grid" x1="${x}" x2="${x}" y1="${M.t}" y2="${M.t + ph}"/>`);
      if (every > 1 && X(t) > M.l + 22 && X(t) < M.l + pw - 22) parts.push(`<text class="hg-axis" x="${x}" y="${H - 8}" text-anchor="middle">${esc(dayLabel(t))}</text>`);
    });
    if (every === 1) {
      const edges = [v.x0].concat(midnights, [v.x1]);
      for (let i = 0; i < edges.length - 1; i++) {
        const a = X(edges[i]), b = X(edges[i + 1]);
        if (b - a >= 52) parts.push(`<text class="hg-axis" x="${((a + b) / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(dayLabel(edges[i] + 3600000))}</text>`);
      }
    }

    // Threshold lines + right-margin labels. Labels that would overlap are pushed down and
    // joined to their line by a short leader, so every category stays named.
    let lastLabelY = -99;
    [...thr].reverse().forEach(t => {
      if (t.v < y0 || t.v > y1) return;
      const y = Y(t.v);
      parts.push(`<line x1="${M.l}" x2="${M.l + pw}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="${t.color}" stroke-width="1" opacity="0.75"/>`);
      const ly = Math.max(y, lastLabelY + 11);
      if (ly > M.t + ph + 6) return;
      const xa = M.l + pw;
      parts.push(`<polyline points="${xa},${y.toFixed(1)} ${xa + 4},${ly.toFixed(1)} ${xa + 12},${ly.toFixed(1)}" fill="none" stroke="${t.color}" stroke-width="${ly === y ? 2 : 1.5}"/>`);
      parts.push(`<text class="hg-thr" x="${xa + 15}" y="${ly.toFixed(1)}" dy="0.32em">${esc(t.label.toUpperCase())} ${esc(fmtVal(t.v))}</text>`);
      lastLabelY = ly;
    });

    // Now marker
    if (v.now >= v.x0 && v.now <= v.x1) {
      const x = X(v.now).toFixed(1);
      parts.push(`<line class="hg-now" x1="${x}" x2="${x}" y1="${M.t - 4}" y2="${M.t + ph}"/>`);
      parts.push(`<text class="hg-axis hg-now-label" x="${x}" y="${M.t - 6}" text-anchor="middle">NOW</text>`);
    }

    // Series paths (observed breaks on data gaps)
    function pathFor(arr, gapMs) {
      let dstr = '', prev = null;
      arr.forEach(pt => {
        const cmd = !prev || pt.t - prev.t > gapMs ? 'M' : 'L';
        dstr += cmd + X(pt.t).toFixed(1) + ' ' + Y(pt[k]).toFixed(1);
        prev = pt;
      });
      return dstr;
    }
    if (v.obs.length) parts.push(`<path d="${pathFor(v.obs, 3 * 3600000)}" fill="none" stroke="${SERIES.obs.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    if (v.fcst.length) parts.push(`<path d="${pathFor(v.fcst, 2 * DAY)}" fill="none" stroke="${SERIES.fcst.color}" stroke-width="2" stroke-dasharray="6 4" stroke-linejoin="round" stroke-linecap="round"/>`);

    // End markers + selective direct labels: latest observation, forecast crest
    const labels = [];
    function marker(pt, color) {
      parts.push(`<circle cx="${X(pt.t).toFixed(1)}" cy="${Y(pt[k]).toFixed(1)}" r="4" fill="${color}" stroke="${SURFACE}" stroke-width="2"/>`);
    }
    function label(pt, text) {
      const x = X(pt.t), y = Y(pt[k]);
      const w = text.length * 5.6;
      const anchorEnd = x + 8 + w > M.l + pw;
      const ly = y - 9 < M.t + 8 ? y + 15 : y - 9;
      const box = { x: anchorEnd ? x - 8 - w : x + 8, y: ly - 8, w, h: 10 };
      if (labels.some(b => b.x < box.x + box.w && box.x < b.x + b.w && b.y < box.y + box.h && box.y < b.y + b.h)) return;
      labels.push(box);
      parts.push(`<text class="hg-dlabel" x="${(anchorEnd ? x - 8 : x + 8).toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchorEnd ? 'end' : 'start'}">${esc(text)}</text>`);
    }
    const lastObs = v.obs[v.obs.length - 1];
    const crest = v.fcst.length ? v.fcst.reduce((a, b) => (b[k] > a[k] ? b : a)) : null;
    if (crest) { marker(crest, SERIES.fcst.color); label(crest, 'Crest ' + fmtVal(crest[k], m.units)); }
    if (lastObs) { marker(lastObs, SERIES.obs.color); label(lastObs, fmtVal(lastObs[k], m.units)); }

    // Hover layer (updated in place by setHover)
    parts.push(`<g class="hg-hover" visibility="hidden"><line class="hg-cross" y1="${M.t}" y2="${M.t + ph}"/>
      <circle class="hg-hdot obs" r="4" fill="${SERIES.obs.color}" stroke="${SURFACE}" stroke-width="2"/>
      <circle class="hg-hdot fcst" r="4" fill="${SERIES.fcst.color}" stroke="${SURFACE}" stroke-width="2"/></g>`);

    els.svg.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${parts.join('')}</svg>`;

    // Points the crosshair can snap to (observed + forecast, time-ordered)
    const points = v.obs.map(pt => ({ t: pt.t, src: 'obs' })).concat(v.fcst.map(pt => ({ t: pt.t, src: 'fcst' }))).sort((a, b) => a.t - b.t);
    st.geom = { W, H, M, pw, ph, X, Y, x0: v.x0, x1: v.x1, obs: v.obs, fcst: v.fcst, points, lastObsIdx: lastObs ? points.findIndex(p => p.src === 'obs' && p.t === lastObs.t) : -1 };
    const summary = `${m.name} hydrograph for ${d.name || d.lid}. ` +
      (lastObs ? `Latest observation ${fmtVal(lastObs[k], m.units)} at ${stamp(lastObs.t)}. ` : '') +
      (crest ? `Forecast crest ${fmtVal(crest[k], m.units)} at ${stamp(crest.t)}.` : 'No official forecast.') +
      ' Use the arrow keys to read values, or switch to the table view.';
    els.chart.setAttribute('aria-label', summary);
    if (st.hoverIdx >= 0) setHover(Math.min(st.hoverIdx, points.length - 1));
  }

  function categoryFor(val, thr) {
    let cat = null;
    thr.forEach(t => { if (val >= t.v) cat = t; });
    return cat;
  }

  function setHover(idx) {
    const g = st.geom;
    const hover = els.svg.querySelector('.hg-hover');
    if (!g || !hover || idx < 0 || !g.points.length) {
      st.hoverIdx = -1;
      if (hover) hover.setAttribute('visibility', 'hidden');
      els.tip.hidden = true;
      return;
    }
    idx = Math.max(0, Math.min(idx, g.points.length - 1));
    st.hoverIdx = idx;
    const d = st.data, k = st.measure, alt = k === 'p' ? 's' : 'p';
    const m = d.m[k], ma = d.m[alt];
    const t = g.points[idx].t;
    const x = g.X(t);
    hover.setAttribute('visibility', 'visible');
    const cross = hover.querySelector('.hg-cross');
    cross.setAttribute('x1', x.toFixed(1)); cross.setAttribute('x2', x.toFixed(1));

    const rows = [];
    [['obs', g.obs], ['fcst', g.fcst]].forEach(([key, arr]) => {
      const dot = hover.querySelector('.hg-hdot.' + key);
      const inRange = arr.length && t >= arr[0].t && t <= arr[arr.length - 1].t;
      const pt = inRange ? arr[nearestIdx(arr, t)] : null;
      if (!pt) { dot.setAttribute('visibility', 'hidden'); return; }
      dot.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', g.X(pt.t).toFixed(1));
      dot.setAttribute('cy', g.Y(pt[k]).toFixed(1));
      const cat = categoryFor(pt[k], d.thr[k]);
      rows.push(`<div class="hg-tip-row"><i class="hg-key${key === 'fcst' ? ' dashed' : ''}" style="${key === 'fcst' ? 'color' : 'background'}:${SERIES[key].color}"></i>
        <b>${esc(fmtVal(pt[k], m.units))}</b><span>${SERIES[key].label}${pt[alt] != null ? ' · ' + esc(fmtVal(pt[alt], ma.units)) : ''}${cat ? ' · ' + esc(cat.label) : ''}</span></div>`);
    });
    els.tip.innerHTML = `<div class="hg-tip-time">${esc(stamp(t))}</div>${rows.join('')}`;
    els.tip.hidden = false;
    const tipW = els.tip.offsetWidth || 170;
    const left = x + 14 + tipW > g.W ? x - 14 - tipW : x + 14;
    els.tip.style.left = Math.max(2, left) + 'px';
    els.tip.style.top = (g.M.t + 2) + 'px';
  }

  function onPointer(e) {
    const g = st.geom;
    if (!g || st.view !== 'chart') return;
    const svg = els.svg.querySelector('svg');
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const px = (e.clientX - r.left) * (g.W / r.width);
    if (px < g.M.l - 6 || px > g.M.l + g.pw + 6) { if (e.pointerType === 'mouse') setHover(-1); return; }
    const t = g.x0 + (px - g.M.l) / g.pw * (g.x1 - g.x0);
    setHover(nearestIdx(g.points, t));
  }

  function onKey(e) {
    const g = st.geom;
    if (!g) return;
    const big = Math.max(1, Math.round(g.points.length / 20));
    let i = st.hoverIdx < 0 ? (g.lastObsIdx >= 0 ? g.lastObsIdx : 0) : st.hoverIdx;
    if (e.key === 'ArrowLeft') i -= e.shiftKey ? big : 1;
    else if (e.key === 'ArrowRight') i += e.shiftKey ? big : 1;
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = g.points.length - 1;
    else if (e.key === 'Escape' && st.hoverIdx >= 0) { setHover(-1); e.stopPropagation(); return; }
    else return;
    e.preventDefault();
    setHover(i);
  }

  function renderTable() {
    const d = st.data;
    if (!d) { els.table.innerHTML = ''; return; }
    const v = computeView();
    const k = st.measure, alt = k === 'p' ? 's' : 'p';
    // Observations thinned to the top of each hour; every forecast point kept.
    const rows = v.fcst.map(x => Object.assign({ src: 'Forecast' }, x))
      .concat(v.obs.filter(x => new Date(x.t).getUTCMinutes() === 0).map(x => Object.assign({ src: 'Observed' }, x)))
      .sort((a, b) => b.t - a.t);
    els.table.innerHTML = `<table><thead><tr><th>Time (${esc(TZ === 'America/Chicago' ? 'Central' : TZ)})</th>
      <th>${esc(d.m[k].name)}${d.m[k].units ? ' (' + esc(d.m[k].units) + ')' : ''}</th>
      <th>${esc(d.m[alt].name)}${d.m[alt].units ? ' (' + esc(d.m[alt].units) + ')' : ''}</th><th>Type</th></tr></thead>
      <tbody>${rows.map(r => `<tr class="${r.src === 'Forecast' ? 'f' : ''}"><td>${esc(stamp(r.t))}</td><td>${esc(fmtVal(r[k]))}</td><td>${esc(fmtVal(r[alt]))}</td><td>${r.src}</td></tr>`).join('') ||
      '<tr><td colspan="4">No data in this window.</td></tr>'}</tbody></table>`;
  }

  function renderNotes() {
    const d = st.data;
    if (!d) { els.notes.innerHTML = ''; els.nav.innerHTML = ''; return; }
    const out = [];
    if (!d.inService) out.push(`<div class="hg-note warn">Gauge out of service${d.serviceMsg ? ': ' + esc(d.serviceMsg) : ''}</div>`);
    // Impact statements are stage-based.
    const stageKey = /stage/i.test(d.m.p.name) ? 'p' : null;
    if (stageKey && d.impacts.length) {
      const lastObs = [...d.obs].reverse().find(x => x.p != null);
      const fc = d.fcst.filter(x => x.p != null);
      const crest = fc.length ? fc.reduce((a, b) => (b.p > a.p ? b : a)) : null;
      const ref = crest && (!lastObs || crest.p >= lastObs.p) ? { v: crest.p, what: 'forecast crest' } : lastObs ? { v: lastObs.p, what: 'current level' } : null;
      if (ref) {
        const at = d.impacts.filter(i => i.v <= ref.v).pop();
        const next = d.impacts.find(i => i.v > ref.v);
        if (at) out.push(`<div class="hg-note"><b>At ${esc(fmtVal(at.v, d.m.p.units))}</b> (${esc(ref.what)} ${esc(fmtVal(ref.v, d.m.p.units))}): ${esc(at.text)}</div>`);
        if (next) out.push(`<div class="hg-note"><b>Next impact at ${esc(fmtVal(next.v, d.m.p.units))}:</b> ${esc(next.text)}</div>`);
      }
    }
    const crestBits = [];
    if (d.record) crestBits.push(`Record crest <b>${esc(fmtVal(d.record.stage, 'ft'))}</b> · ${esc(fmtDate.format(Date.parse(d.record.occurredTime)))}`);
    if (d.recent) crestBits.push(`Last crest <b>${esc(fmtVal(d.recent.stage, 'ft'))}</b> · ${esc(fmtDate.format(Date.parse(d.recent.occurredTime)))}`);
    if (crestBits.length) out.push(`<div class="hg-note dim">${crestBits.join(' &nbsp;·&nbsp; ')}</div>`);
    if (!d.fcst.length && d.reliability) out.push(`<div class="hg-note dim">${esc(d.reliability)}</div>`);
    els.notes.innerHTML = out.join('');

    const nav = [];
    if (d.upstream) nav.push(`<button type="button" class="hg-link" data-hg-lid="${esc(d.upstream)}">↑ UPSTREAM ${esc(d.upstream)}</button>`);
    if (d.downstream) nav.push(`<button type="button" class="hg-link" data-hg-lid="${esc(d.downstream)}">↓ DOWNSTREAM ${esc(d.downstream)}</button>`);
    els.nav.innerHTML = nav.join('');
  }

  function renderStatus() {
    const d = st.data;
    if (st.loading && !d) { els.status.textContent = 'Loading NWPS data…'; return; }
    if (st.error && !d) { els.status.textContent = ''; return; }
    if (!d) { els.status.textContent = ''; return; }
    const src = st.preferProxy ? 'NWPS via proxy' : 'NWPS';
    els.status.textContent = (st.loading ? 'Refreshing… · ' : 'Updated ' + U.fmtTime(d.fetchedAt) + ' · ') + src +
      (Number.isFinite(d.fcstIssued) ? ' · forecast issued ' + stamp(d.fcstIssued) : '');
  }

  function renderFallback() {
    const err = st.error;
    const meta = err && err.meta;
    const img = meta && meta.images && meta.images.hydrograph && meta.images.hydrograph.default ||
      'https://water.noaa.gov/resources/hydrographs/' + encodeURIComponent(String(st.lid).toLowerCase()) + '_hg.png';
    const why = err.blocked
      ? 'Your browser blocked the NWPS API request (CORS). Setting WX_CONFIG.proxyBase (the Pi server or the Worker) fixes this.'
      : 'The NWPS API request failed (' + (err.message || 'error') + ').';
    els.svg.innerHTML = `<div class="hg-fallback"><div class="hg-note warn">${esc(why)} Showing the NWPS hydrograph image instead.</div>
      <img src="${esc(img)}" alt="NWPS hydrograph for ${esc(st.lid)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'hg-empty',textContent:'No hydrograph image is available for this gauge.'}))"></div>`;
    els.tip.hidden = true;
    st.geom = null;
  }

  function renderAll() {
    if (!els) return;
    renderHeader();
    syncSegs();
    renderTiles();
    const showTable = st.view === 'table' && !!st.data;
    els.table.hidden = !showTable;
    els.chart.hidden = showTable;
    document.getElementById('hg-legend').hidden = showTable || !st.data;
    els.chart.classList.toggle('busy', st.loading && !!st.data);
    if (st.data) {
      const d = st.data;
      els.legendNote.textContent = d.fcst.length ? '' : 'no forecast issued';
      if (showTable) renderTable(); else renderChart();
    } else if (st.error) {
      renderFallback();
    } else {
      els.svg.innerHTML = '<div class="hg-empty">Loading hydrograph…</div>';
    }
    renderNotes();
    renderStatus();
  }

  async function fetchAndRender(force) {
    const gen = ++st.gen;
    const lid = st.lid;
    st.loading = true;
    renderAll();
    try {
      const data = await load(lid, force);
      if (gen !== st.gen) return;
      st.data = data;
      st.error = null;
      if (!data.m[st.measure].has) st.measure = data.m.p.has ? 'p' : 's';
    } catch (err) {
      if (gen !== st.gen) return;
      console.warn('NWPS hydrograph failed for', lid, err);
      if (!st.data) st.error = err;
    } finally {
      if (gen === st.gen) { st.loading = false; renderAll(); }
    }
  }

  // ── public API ─────────────────────────────────────────────────────────────
  function open(propsOrLid, opts) {
    if (!ensureEls()) return;
    const props = typeof propsOrLid === 'string' ? { gaugelid: propsOrLid } : (propsOrLid || {});
    const lid = String(props.gaugelid || props.lid || '').trim().toUpperCase();
    if (!lid) return;
    if (!(opts && opts.fromHistory)) st.history = [];
    const same = lid === st.lid;
    st.lid = lid;
    st.props = props;
    if (!same) { st.data = null; st.error = null; st.hoverIdx = -1; st.measure = 'p'; }
    els.panel.classList.add('open');
    els.panel.setAttribute('aria-hidden', 'false');
    els.body.scrollTop = 0;
    fetchAndRender(false);
    clearInterval(st.timer);
    st.timer = setInterval(() => { if (!document.hidden && isOpen()) fetchAndRender(true); }, REFRESH_MS);
  }

  function close() {
    clearInterval(st.timer);
    st.timer = null;
    st.gen++;
    st.loading = false;
    st.history = [];
    if (!els) {
      const panel = document.getElementById('river-panel');
      if (panel) { panel.classList.remove('open'); panel.setAttribute('aria-hidden', 'true'); }
      return;
    }
    setHover(-1);
    els.panel.classList.remove('open');
    els.panel.setAttribute('aria-hidden', 'true');
  }

  function isOpen() { return !!(els && els.panel.classList.contains('open')); }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen() && !e.defaultPrevented) {
      const modal = document.getElementById('image-modal');
      if (modal && modal.classList.contains('show')) return;
      close();
    }
  });

  AWX.hydrograph = { open, close, isOpen, refresh: () => isOpen() && fetchAndRender(true) };
})();
