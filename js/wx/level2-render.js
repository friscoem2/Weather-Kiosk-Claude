/*
 * level2-render.js
 * Polar → Web Mercator rasteriser for packed NEXRAD sweeps (see nexrad-decode.js).
 * Renders only the requested viewport so detail stays at native gate resolution at any zoom.
 */
(function (root) {
  'use strict';

  const D2R = Math.PI / 180;
  const R2D = 180 / Math.PI;
  const EARTH_R = 6371008.8;

  const PRODUCTS = {
    REF: {
      label: 'Reflectivity', unit: 'dBZ', decimals: 1,
      convert: v => v,
      minVisible: 5,
      stops: [[5, '#04e9e7'], [10, '#019ff4'], [15, '#0300f4'], [20, '#02fd02'], [25, '#01c501'], [30, '#008e00'],
        [35, '#fdf802'], [40, '#e5bc00'], [45, '#fd9500'], [50, '#fd0000'], [55, '#d40000'], [60, '#bc0000'],
        [65, '#f800fd'], [70, '#9854c6'], [75, '#fdfdfd']]
    },
    VEL: {
      label: 'Velocity', unit: 'kt', decimals: 0,
      convert: v => v * 1.943844,
      rangeFolded: '#7a2bbf',
      stops: [[-80, '#9effcb'], [-64, '#00ff8c'], [-48, '#00e000'], [-32, '#00b000'], [-16, '#007a00'], [-4, '#2f5a2f'],
        [0, '#4f4f4f'], [4, '#5a2f2f'], [16, '#8c0000'], [32, '#c80000'], [48, '#ff1e1e'], [64, '#ff7a7a'], [80, '#ffd0d0']]
    },
    RHO: {
      label: 'Correlation Coefficient', unit: 'CC', decimals: 3,
      convert: v => v,
      maskByRef: 10,
      stops: [[0.2, '#140a3c'], [0.45, '#2d2a96'], [0.6, '#3c5ad2'], [0.7, '#1e9be0'], [0.8, '#14c8a0'], [0.85, '#64dc3c'],
        [0.9, '#d2e628'], [0.93, '#ffd21e'], [0.95, '#ff9b14'], [0.97, '#ff5014'], [0.99, '#d21e3c'], [1.0, '#b40a5a'], [1.05, '#ffd2f0']]
    },
    ZDR: {
      label: 'Differential Reflectivity', unit: 'dB', decimals: 1,
      convert: v => v,
      maskByRef: 10,
      stops: [[-4, '#3c3c3c'], [-2, '#8c8c8c'], [-0.5, '#c8c8dc'], [0, '#4664c8'], [0.5, '#2896e6'], [1, '#1ec8c8'],
        [1.5, '#28d278'], [2, '#5ae628'], [2.5, '#c8eb1e'], [3, '#fadc14'], [4, '#fa9614'], [5, '#f03c1e'], [6, '#dc28b4'], [8, '#ffffff']]
    }
  };

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }

  function colorAt(stops, v) {
    if (v <= stops[0][0]) return hexToRgb(stops[0][1]);
    for (let i = 1; i < stops.length; i++) {
      if (v <= stops[i][0]) {
        const [v0, c0] = stops[i - 1];
        const [v1, c1] = stops[i];
        const t = (v - v0) / (v1 - v0);
        const a = hexToRgb(c0), b = hexToRgb(c1);
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
      }
    }
    return hexToRgb(stops[stops.length - 1][1]);
  }

  /** Raw gate word → RGBA lookup table for a packed moment. */
  function buildLut(packed, alpha) {
    const prod = PRODUCTS[packed.moment];
    const size = packed.wordSize === 16 ? 65536 : 256;
    const lut = new Uint8ClampedArray(size * 4);
    const a = alpha == null ? 235 : alpha;
    for (let raw = 0; raw < size; raw++) {
      if (raw === 0) continue;
      if (raw === 1) {
        if (prod && prod.rangeFolded) {
          const c = hexToRgb(prod.rangeFolded);
          lut.set([c[0], c[1], c[2], a], raw * 4);
        }
        continue;
      }
      const value = prod ? prod.convert((raw - packed.offset) / packed.scale) : (raw - packed.offset) / packed.scale;
      if (prod && prod.minVisible != null && value < prod.minVisible) continue;
      const c = colorAt(prod.stops, value);
      lut[raw * 4] = c[0];
      lut[raw * 4 + 1] = c[1];
      lut[raw * 4 + 2] = c[2];
      lut[raw * 4 + 3] = a;
    }
    return lut;
  }

  function mercY(lat) {
    const s = Math.sin(Math.max(-85.05112878, Math.min(85.05112878, lat)) * D2R);
    return 0.5 * Math.log((1 + s) / (1 - s));
  }
  function invMercY(y) {
    return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) * R2D;
  }

  /**
   * Rasterise a packed sweep into an RGBA buffer for a Web Mercator viewport.
   * opts: { width, height, north, south, west, east, site:{lat,lon}, lut, mask?:{packed, minRaw} }
   */
  function renderSweep(packed, opts) {
    const W = opts.width | 0, H = opts.height | 0;
    const out = new Uint8ClampedArray(W * H * 4);
    if (!packed || !W || !H) return out;
    const lut = opts.lut;
    const data = packed.data;
    const ng = packed.ng;
    const first = packed.first;
    const invInterval = 1 / packed.interval;
    const azLut = packed.azLut;
    const cosElev = Math.cos((packed.elevAngle || 0.5) * D2R);
    const maxRange = first + packed.interval * ng;
    const maxC = (maxRange * cosElev) / EARTH_R;
    const cosMaxC = Math.cos(maxC);

    const mask = opts.mask && opts.mask.packed;
    const maskMin = opts.mask ? opts.mask.minRaw : 0;
    const mData = mask ? mask.data : null;
    const mNg = mask ? mask.ng : 0;
    const mFirst = mask ? mask.first : 0;
    const mInv = mask ? 1 / mask.interval : 0;
    const mAzLut = mask ? mask.azLut : null;

    const lat0 = opts.site.lat * D2R;
    const lon0 = opts.site.lon;
    const sinP0 = Math.sin(lat0), cosP0 = Math.cos(lat0);

    const cosDL = new Float64Array(W);
    const sinDL = new Float64Array(W);
    const dLon = (opts.east - opts.west) / W;
    for (let x = 0; x < W; x++) {
      const dl = (opts.west + (x + 0.5) * dLon - lon0) * D2R;
      cosDL[x] = Math.cos(dl);
      sinDL[x] = Math.sin(dl);
    }
    const yN = mercY(opts.north), yS = mercY(opts.south);
    const dy = (yS - yN) / H;
    const maxLatDeg = maxC * R2D + 0.5;

    for (let y = 0; y < H; y++) {
      const lat = invMercY(yN + (y + 0.5) * dy);
      if (Math.abs(lat - opts.site.lat) > maxLatDeg) continue;
      const phi = lat * D2R;
      const sinP = Math.sin(phi), cosP = Math.cos(phi);
      const A = sinP0 * sinP, B = cosP0 * cosP, C = cosP0 * sinP, Dd = sinP0 * cosP;
      let o = y * W * 4;
      for (let x = 0; x < W; x++, o += 4) {
        const cl = cosDL[x];
        let cosc = A + B * cl;
        if (cosc < cosMaxC) continue;
        if (cosc > 1) cosc = 1;
        const slant = (Math.acos(cosc) * EARTH_R) / cosElev;
        const gi = ((slant - first) * invInterval + 0.5) | 0;
        if (gi < 0 || gi >= ng) continue;
        let az = Math.atan2(sinDL[x] * cosP, C - Dd * cl) * R2D;
        if (az < 0) az += 360;
        let bin = (az * 10) | 0;
        if (bin >= 3600) bin = 3599;
        const ri = azLut[bin];
        if (ri < 0) continue;
        const raw = data[ri * ng + gi];
        if (raw === 0) continue;
        if (mData) {
          const mri = mAzLut[bin];
          const mgi = ((slant - mFirst) * mInv + 0.5) | 0;
          if (mri < 0 || mgi < 0 || mgi >= mNg || mData[mri * mNg + mgi] < maskMin) continue;
        }
        const li = raw * 4;
        const alpha = lut[li + 3];
        if (!alpha) continue;
        out[o] = lut[li];
        out[o + 1] = lut[li + 1];
        out[o + 2] = lut[li + 2];
        out[o + 3] = alpha;
      }
    }
    return out;
  }

  /** Value of a packed moment at one lat/lon. */
  function sampleSweep(packed, site, lat, lon) {
    if (!packed) return null;
    const lat0 = site.lat * D2R;
    const phi = lat * D2R;
    const dl = (lon - site.lon) * D2R;
    let cosc = Math.sin(lat0) * Math.sin(phi) + Math.cos(lat0) * Math.cos(phi) * Math.cos(dl);
    cosc = Math.min(1, Math.max(-1, cosc));
    const ground = Math.acos(cosc) * EARTH_R;
    const slant = ground / Math.cos((packed.elevAngle || 0.5) * D2R);
    let az = Math.atan2(Math.sin(dl) * Math.cos(phi), Math.cos(lat0) * Math.sin(phi) - Math.sin(lat0) * Math.cos(phi) * Math.cos(dl)) * R2D;
    if (az < 0) az += 360;
    const gi = Math.round((slant - packed.first) / packed.interval);
    const result = { rangeKm: ground / 1000, az, value: null, flag: null };
    if (gi < 0 || gi >= packed.ng) { result.flag = 'out of range'; return result; }
    const ri = packed.azLut[Math.min(3599, (az * 10) | 0)];
    if (ri < 0) { result.flag = 'no radial'; return result; }
    const raw = packed.data[ri * packed.ng + gi];
    if (raw === 0) { result.flag = 'below threshold'; return result; }
    if (raw === 1) { result.flag = 'range folded'; return result; }
    const prod = PRODUCTS[packed.moment];
    const v = (raw - packed.offset) / packed.scale;
    result.value = prod ? prod.convert(v) : v;
    return result;
  }

  const api = { PRODUCTS, buildLut, renderSweep, sampleSweep, colorAt, mercY, invMercY };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Level2Render = api;
})(typeof self !== 'undefined' ? self : this);
