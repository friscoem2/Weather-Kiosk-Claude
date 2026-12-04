/*
 * level2-worker.js
 * Finds the newest NEXRAD Level II volume for a site on the public Unidata/AWS bucket,
 * streams it, stops downloading once the lowest sweeps are complete, and rasterises
 * viewport images for the main thread.
 */
/* global importScripts, NexradDecode, Level2Render */
importScripts('nexrad-decode.js', 'level2-render.js');

const S3_BASE = 'https://unidata-nexrad-level2.s3.amazonaws.com';
const WANTED = ['REF', 'VEL', 'RHO', 'ZDR'];

let proxyBase = '';
let preferProxy = false;
let volume = null;
let loadController = null;

function post(type, payload, transfer) {
  self.postMessage(Object.assign({ type }, payload || {}), transfer || []);
}

async function fetchS3(pathAndQuery, init) {
  const direct = S3_BASE + pathAndQuery;
  const viaProxy = proxyBase ? proxyBase + '/nexrad' + pathAndQuery : null;
  const order = (preferProxy && viaProxy) ? [viaProxy, direct] : [direct, viaProxy].filter(Boolean);
  let lastErr = null;
  for (const url of order) {
    try {
      const res = await fetch(url, init || {});
      if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + (url === viaProxy ? 'proxy' : 'S3'));
      if (url === viaProxy) preferProxy = true;
      return res;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      lastErr = err;
    }
  }
  const hint = proxyBase ? '' : ' (if this is a CORS block, set WX_CONFIG.proxyBase)';
  throw new Error(((lastErr && lastErr.message) || 'Level II request failed') + hint);
}

function pad(n, w) { return String(n).padStart(w || 2, '0'); }

function keyTime(key) {
  const m = /(\d{8})_(\d{6})/.exec(key || '');
  if (!m) return null;
  const d = m[1], t = m[2];
  return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
}

async function listKeys(prefix, startAfter) {
  let q = '/?list-type=2&prefix=' + encodeURIComponent(prefix);
  if (startAfter) q += '&start-after=' + encodeURIComponent(startAfter);
  const res = await fetchS3(q, { cache: 'no-store' });
  const xml = await res.text();
  const keys = [];
  const re = /<Key>([^<]+)<\/Key>/g;
  let m;
  while ((m = re.exec(xml))) {
    const k = m[1];
    if (/_MDM$/.test(k)) continue;
    if (!/_V\d{2}(\.gz)?$/.test(k)) continue;
    keys.push(k);
  }
  return keys.sort();
}

async function findLatestKey(site) {
  const SITE = String(site || '').toUpperCase();
  const now = Date.now();
  for (let dayBack = 0; dayBack <= 1; dayBack++) {
    const d = new Date(now - dayBack * 86400000);
    const ymd = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
    const prefix = d.getUTCFullYear() + '/' + pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate()) + '/' + SITE + '/';
    if (dayBack === 0) {
      const t = new Date(now - 2 * 3600000);
      if (t.getUTCDate() === d.getUTCDate()) {
        const startAfter = prefix + SITE + ymd + '_' + pad(t.getUTCHours()) + pad(t.getUTCMinutes()) + pad(t.getUTCSeconds());
        const recent = await listKeys(prefix, startAfter);
        if (recent.length) return recent[recent.length - 1];
      }
    }
    const all = await listKeys(prefix);
    if (all.length) return all[all.length - 1];
  }
  return null;
}

function encodeKeyPath(key) {
  return '/' + String(key).split('/').map(encodeURIComponent).join('/');
}

async function loadVolume(key, id) {
  if (loadController) loadController.abort();
  loadController = new AbortController();
  const signal = loadController.signal;
  const collector = new NexradDecode.Level2Collector({ moments: WANTED });
  const parser = new NexradDecode.VolumeStreamParser(collector);
  const res = await fetchS3(encodeKeyPath(key), { signal });
  const total = Number(res.headers.get('content-length')) || 0;
  let lastProgress = 0;
  let stoppedEarly = false;

  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        parser.push(value);
        if (parser.bytesIn - lastProgress > 196608) {
          lastProgress = parser.bytesIn;
          post('progress', { id, bytes: parser.bytesIn, total, records: parser.records, maxElev: collector.maxElev });
        }
        if (parser.compressed && collector.isSatisfied(WANTED)) {
          stoppedEarly = true;
          try { await reader.cancel(); } catch (e) { /* ignore */ }
          break;
        }
      }
      if (done) break;
    }
  } else {
    parser.push(new Uint8Array(await res.arrayBuffer()));
  }
  parser.finish();

  const packed = {};
  for (const m of WANTED) {
    const sweep = collector.completedSweepFor(m, false) || collector.completedSweepFor(m, true);
    if (!sweep) continue;
    const p = NexradDecode.packSweepMoment(sweep, m);
    if (p) packed[m] = p;
  }
  if (!packed.REF && !packed.VEL) throw new Error('No REF/VEL radials decoded from ' + key);
  if (!collector.site) throw new Error('Volume is missing site coordinates');

  const luts = {};
  for (const m in packed) luts[m] = Level2Render.buildLut(packed[m]);

  volume = {
    key,
    site: collector.site,
    vcp: collector.vcp,
    header: parser.header,
    keyTime: keyTime(key),
    packed,
    luts
  };

  const moments = {};
  for (const m in packed) {
    moments[m] = {
      elevAngle: packed[m].elevAngle,
      elevNum: packed[m].elevNum,
      nRad: packed[m].nRad,
      ng: packed[m].ng,
      gateM: packed[m].interval,
      rangeKm: (packed[m].first + packed[m].interval * packed[m].ng) / 1000,
      time: packed[m].time
    };
  }
  return {
    key,
    site: collector.site,
    vcp: collector.vcp,
    icao: parser.header && parser.header.icao,
    volumeTime: (parser.header && parser.header.time) || keyTime(key),
    lastRadialTime: collector.lastRadialTime,
    bytes: parser.bytesIn,
    totalBytes: total,
    stoppedEarly,
    moments
  };
}

function maskFor(moment) {
  const prod = Level2Render.PRODUCTS[moment];
  const ref = volume && volume.packed.REF;
  if (!prod || !prod.maskByRef || !ref) return null;
  return { packed: ref, minRaw: Math.round(prod.maskByRef * ref.scale + ref.offset) };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  try {
    if (msg.type === 'config') {
      proxyBase = String(msg.proxyBase || '').replace(/\/+$/, '');
      if (!proxyBase) preferProxy = false;
      return;
    }
    if (msg.type === 'latest') {
      const key = await findLatestKey(msg.site);
      post('latest', { id: msg.id, site: msg.site, key, keyTime: keyTime(key) });
      return;
    }
    if (msg.type === 'load') {
      const meta = await loadVolume(msg.key, msg.id);
      post('loaded', { id: msg.id, meta });
      return;
    }
    if (msg.type === 'render') {
      const packed = volume && volume.packed[msg.moment];
      const w = Math.max(1, msg.width | 0), h = Math.max(1, msg.height | 0);
      if (!packed) {
        const empty = new Uint8ClampedArray(w * h * 4);
        post('rendered', { id: msg.id, width: w, height: h, bounds: msg.bounds, buffer: empty.buffer, missing: true }, [empty.buffer]);
        return;
      }
      const rgba = Level2Render.renderSweep(packed, {
        width: w, height: h,
        north: msg.bounds.north, south: msg.bounds.south, west: msg.bounds.west, east: msg.bounds.east,
        site: volume.site,
        lut: volume.luts[msg.moment],
        mask: maskFor(msg.moment)
      });
      post('rendered', { id: msg.id, width: w, height: h, bounds: msg.bounds, buffer: rgba.buffer, key: volume.key }, [rgba.buffer]);
      return;
    }
    if (msg.type === 'sample') {
      const packed = volume && volume.packed[msg.moment];
      const s = packed ? Level2Render.sampleSweep(packed, volume.site, msg.lat, msg.lng) : null;
      if (s && s.value != null && maskFor(msg.moment)) {
        const ref = Level2Render.sampleSweep(volume.packed.REF, volume.site, msg.lat, msg.lng);
        if (!ref || ref.value == null || ref.value < Level2Render.PRODUCTS[msg.moment].maskByRef) {
          s.value = null;
          s.flag = 'masked (weak echo)';
        }
      }
      post('sample', { id: msg.id, moment: msg.moment, sample: s });
      return;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      post('aborted', { id: msg.id, requestType: msg.type });
      return;
    }
    post('error', { id: msg.id, requestType: msg.type, message: (err && err.message) || String(err) });
  }
};
