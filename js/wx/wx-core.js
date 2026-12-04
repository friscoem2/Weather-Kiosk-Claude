/*
 * wx-core.js
 * Shared helpers for the add-on weather modules (js/wx/*.js).
 * Every module here is lazy: nothing is fetched until its control is switched on.
 */
(function () {
  'use strict';

  const AW = window.AW || {};
  const AWX = window.AWX = window.AWX || {};
  const map = AW.map;
  const TZ = 'America/Chicago';

  function cfg() {
    return Object.assign({ proxyBase: '', windDataUrl: '' }, window.WX_CONFIG || {});
  }

  function proxyBase() {
    return String(cfg().proxyBase || '').trim().replace(/\/+$/, '');
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function fetchWithTimeout(url, opts) {
    const o = Object.assign({ timeout: 20000 }, opts || {});
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), o.timeout);
    if (o.signal) {
      if (o.signal.aborted) ctrl.abort();
      else o.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    }
    try {
      const res = await fetch(url, Object.assign({}, o, { signal: ctrl.signal }));
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status);
        err.status = res.status;
        err.response = res;
        throw err;
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchJSON(url, opts) {
    const res = await fetchWithTimeout(url, opts);
    return res.json();
  }

  async function fetchText(url, opts) {
    const res = await fetchWithTimeout(url, opts);
    return res.text();
  }

  function fmtTime(ms, withDay) {
    if (!Number.isFinite(ms)) return '—';
    const opts = { timeZone: TZ, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    if (withDay) opts.weekday = 'short';
    return new Date(ms).toLocaleString('en-US', opts);
  }

  function fmtDateTime(ms) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  }

  function ago(ms) {
    if (!Number.isFinite(ms)) return '—';
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 0) return 'in ' + fmtDuration(-s);
    return fmtDuration(s) + ' ago';
  }

  function fmtDuration(s) {
    if (s < 90) return s + ' s';
    const m = Math.round(s / 60);
    if (m < 90) return m + ' min';
    const h = Math.round(m / 6) / 10;
    if (h < 48) return h + ' h';
    return Math.round(h / 24) + ' d';
  }

  /** Parse SPC/WPC style YYYYMMDDHHMM (UTC) strings. */
  function parseCompactUtc(s) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(s || ''));
    if (!m) return NaN;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  }

  const scriptCache = new Map();
  function loadScript(src) {
    if (scriptCache.has(src)) return scriptCache.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { scriptCache.delete(src); reject(new Error('Failed to load ' + src)); };
      document.head.appendChild(s);
    });
    scriptCache.set(src, p);
    return p;
  }

  function loadCss(href) {
    if (document.querySelector('link[data-wx-href="' + href + '"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = href;
    l.setAttribute('data-wx-href', href);
    document.head.appendChild(l);
  }

  function pane(name, zIndex, interactive) {
    let p = map.getPane(name);
    if (!p) {
      p = map.createPane(name);
      p.style.zIndex = String(zIndex);
      if (!interactive) p.style.pointerEvents = 'none';
    }
    return p;
  }

  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem('awWeather.wx.' + key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('awWeather.wx.' + key, JSON.stringify(value)); } catch (e) { /* ignore */ }
    }
  };

  /** Wire a row of [data-val] buttons as a single-choice segmented control. */
  function segmented(container, value, onChange) {
    if (!container) return { set() {} };
    const buttons = Array.from(container.querySelectorAll('[data-val]'));
    function set(v) {
      buttons.forEach(b => b.classList.toggle('on', b.getAttribute('data-val') === String(v)));
    }
    buttons.forEach(b => b.addEventListener('click', () => {
      if (b.disabled) return;
      const v = b.getAttribute('data-val');
      set(v);
      onChange(v);
    }));
    set(value);
    return { set, buttons };
  }

  function setStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('err', kind === 'err');
    el.classList.toggle('ok', kind === 'ok');
    el.classList.toggle('busy', kind === 'busy');
  }

  /** Draw a horizontal gradient legend from [value, '#hex'] stops onto a canvas. */
  function drawGradientLegend(canvas, stops, labels) {
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 240, h = canvas.clientHeight || 10;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    const min = stops[0][0], max = stops[stops.length - 1][0];
    const g = ctx.createLinearGradient(0, 0, canvas.width, 0);
    stops.forEach(([v, c]) => g.addColorStop(Math.max(0, Math.min(1, (v - min) / (max - min))), c));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const scale = canvas.nextElementSibling;
    if (scale && scale.classList.contains('wx-legend-scale') && labels) {
      scale.innerHTML = labels.map(l => '<span>' + esc(l) + '</span>').join('');
    }
  }

  /** Leaflet image overlay backed by a <canvas> (used by the Level II renderer). */
  const CanvasOverlay = L.ImageOverlay.extend({
    _initImage: function () {
      const el = this._image = this._url;
      L.DomUtil.addClass(el, 'leaflet-image-layer');
      if (this._zoomAnimated) L.DomUtil.addClass(el, 'leaflet-zoom-animated');
      if (this.options.className) L.DomUtil.addClass(el, this.options.className);
      el.onselectstart = L.Util.falseFn;
      el.onmousemove = L.Util.falseFn;
      if (this.options.zIndex != null) this._updateZIndex();
    }
  });

  function onVisibilityChange(cb) {
    document.addEventListener('visibilitychange', () => cb(!document.hidden));
  }

  // ── Overlay registry (drives the OVERLAYS badge + refresh fan-out) ─────────
  const overlays = [];

  function registerOverlay(mod) {
    overlays.push(mod);
    updateOverlayBadge();
  }

  function updateOverlayBadge() {
    const active = overlays.filter(m => m.isActive && m.isActive());
    const badge = document.getElementById('overlay-count-badge');
    const btn = document.getElementById('btn-overlays');
    if (badge) {
      badge.textContent = String(active.length);
      badge.classList.toggle('show', active.length > 0);
    }
    if (btn) btn.classList.toggle('on', active.length > 0);
  }

  function refreshAll(force) {
    overlays.forEach(m => {
      if (m.isActive && m.isActive() && typeof m.refresh === 'function') {
        try { m.refresh(!!force); } catch (e) { console.warn('Overlay refresh failed', m.id, e); }
      }
    });
  }

  /** Show/hide an option block and keep the toggle button state in sync. */
  function syncToggle(btnId, blockId, on, labelOn, labelOff) {
    const btn = document.getElementById(btnId);
    const block = document.getElementById(blockId);
    if (btn) {
      btn.classList.toggle('on', !!on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (labelOn && labelOff) btn.textContent = on ? labelOn : labelOff;
    }
    if (block) block.hidden = !on;
    updateOverlayBadge();
  }

  AWX.util = {
    cfg, proxyBase, esc, fetchWithTimeout, fetchJSON, fetchText, fmtTime, fmtDateTime, ago, fmtDuration,
    parseCompactUtc, loadScript, loadCss, pane, store, segmented, setStatus, drawGradientLegend,
    onVisibilityChange, syncToggle, TZ
  };
  AWX.CanvasOverlay = CanvasOverlay;
  AWX.registerOverlay = registerOverlay;
  AWX.updateOverlayBadge = updateOverlayBadge;
  AWX.refreshAll = refreshAll;

  document.getElementById('btn-overlays')?.addEventListener('click', () => {
    if (AW.openToolsPanel) AW.openToolsPanel('overlays', true);
  });
})();
