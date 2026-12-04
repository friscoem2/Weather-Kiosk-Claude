/*
 * AW Weather proxy — Cloudflare Worker
 *
 *   GET /health
 *   GET /opensky/states?lamin=&lomin=&lamax=&lomax=[&extended=1]
 *       OpenSky /states/all with OAuth2 client credentials kept server-side.
 *   GET /nexrad/<path>?<query>
 *       Pass-through to the public NEXRAD Level II bucket (unidata-nexrad-level2) for
 *       browsers that are blocked by S3 CORS.
 *   GET /nwps/gauges/<lid>[/stageflow[/observed|/forecast]]
 *       Pass-through to the NWPS river gauge API for the native hydrograph.
 *
 * Secrets (wrangler secret put …):  OPENSKY_CLIENT_ID, OPENSKY_CLIENT_SECRET
 * Optional vars:                     ALLOWED_ORIGINS  (comma list, default "*")
 *                                    MAX_AREA_SQDEG   (default 25 → 1 OpenSky credit per query)
 *                                    CACHE_SECONDS    (default 10)
 */

const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const STATES_URL = 'https://opensky-network.org/api/states/all';
const NEXRAD_BUCKET = 'https://unidata-nexrad-level2.s3.amazonaws.com';
const NWPS_API = 'https://api.water.noaa.gov/nwps/v1';
const NWPS_PATH = /^\/gauges\/[A-Za-z0-9]{3,15}(\/stageflow(\/(observed|forecast))?)?$/;

let tokenCache = { token: null, expires: 0 };
const statesCache = new Map();

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
  const allowOrigin = allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0] || '');
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers': 'X-Rate-Limit-Remaining, X-Rate-Limit-Retry-After-Seconds, Content-Length, Content-Range, X-Cache',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {})
  });
}

async function getToken(env, forceNew) {
  if (!env.OPENSKY_CLIENT_ID || !env.OPENSKY_CLIENT_SECRET) {
    throw Object.assign(new Error('OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET are not set on the proxy'), { status: 500 });
  }
  if (!forceNew && tokenCache.token && Date.now() < tokenCache.expires - 60000) return tokenCache.token;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.OPENSKY_CLIENT_ID,
    client_secret: env.OPENSKY_CLIENT_SECRET
  });
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!res.ok) throw Object.assign(new Error('OpenSky token request failed (HTTP ' + res.status + ')'), { status: res.status === 401 ? 401 : 502 });
  const data = await res.json();
  tokenCache = { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 1800) * 1000 };
  return tokenCache.token;
}

function parseBox(url, env) {
  const n = k => Number(url.searchParams.get(k));
  const box = { lamin: n('lamin'), lomin: n('lomin'), lamax: n('lamax'), lomax: n('lomax') };
  if (![box.lamin, box.lomin, box.lamax, box.lomax].every(Number.isFinite)) return { error: 'lamin, lomin, lamax and lomax are required' };
  if (box.lamin >= box.lamax || box.lomin >= box.lomax) return { error: 'bounding box is inverted' };
  const area = (box.lamax - box.lamin) * (box.lomax - box.lomin);
  const maxArea = Number(env.MAX_AREA_SQDEG) || 25;
  if (area > maxArea) return { error: 'bounding box is ' + area.toFixed(1) + ' sq deg; limit is ' + maxArea };
  const r = v => (Math.round(v * 100) / 100).toFixed(2);
  return { box, key: [r(box.lamin), r(box.lomin), r(box.lamax), r(box.lomax), url.searchParams.get('extended') === '1' ? 'x' : ''].join(',') };
}

async function openskyStates(request, url, env, cors) {
  const parsed = parseBox(url, env);
  if (parsed.error) return json({ error: parsed.error }, 400, cors);
  const ttl = (Number(env.CACHE_SECONDS) || 10) * 1000;
  const hit = statesCache.get(parsed.key);
  if (hit && Date.now() - hit.at < ttl) {
    return new Response(hit.body, { status: 200, headers: Object.assign({}, cors, hit.headers, { 'X-Cache': 'HIT' }) });
  }
  const qs = new URLSearchParams({
    lamin: String(parsed.box.lamin), lomin: String(parsed.box.lomin),
    lamax: String(parsed.box.lamax), lomax: String(parsed.box.lomax)
  });
  if (url.searchParams.get('extended') === '1') qs.set('extended', '1');

  let token = await getToken(env, false);
  let res = await fetch(STATES_URL + '?' + qs, { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 401) {
    token = await getToken(env, true);
    res = await fetch(STATES_URL + '?' + qs, { headers: { Authorization: 'Bearer ' + token } });
  }
  const passHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  ['X-Rate-Limit-Remaining', 'X-Rate-Limit-Retry-After-Seconds'].forEach(h => {
    const v = res.headers.get(h);
    if (v != null) passHeaders[h] = v;
  });
  const body = await res.text();
  if (res.ok) {
    statesCache.set(parsed.key, { at: Date.now(), body, headers: passHeaders });
    if (statesCache.size > 200) statesCache.delete(statesCache.keys().next().value);
  }
  return new Response(body, { status: res.status, headers: Object.assign({}, cors, passHeaders, { 'X-Cache': 'MISS' }) });
}

async function nexrad(request, url, cors) {
  const rest = url.pathname.replace(/^\/nexrad/, '') || '/';
  if (rest.includes('..')) return json({ error: 'bad path' }, 400, cors);
  const upstream = NEXRAD_BUCKET + rest + url.search;
  const headers = {};
  const range = request.headers.get('Range');
  if (range) headers.Range = range;
  const res = await fetch(upstream, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers });
  const out = new Headers(cors);
  ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag'].forEach(h => {
    const v = res.headers.get(h);
    if (v != null) out.set(h, v);
  });
  out.set('Cache-Control', rest === '/' ? 'no-store' : 'public, max-age=3600');
  return new Response(res.body, { status: res.status, headers: out });
}

// Only the gauge endpoints the hydrograph uses, so this can't be used as an open proxy.
async function nwps(url, cors) {
  const rest = url.pathname.replace(/^\/nwps/, '');
  if (!NWPS_PATH.test(rest)) return json({ error: 'unsupported NWPS path' }, 400, cors);
  const res = await fetch(NWPS_API + rest, { headers: { Accept: 'application/json' }, cf: { cacheTtl: 120, cacheEverything: true } });
  const out = new Headers(cors);
  out.set('Content-Type', res.headers.get('Content-Type') || 'application/json; charset=utf-8');
  out.set('Cache-Control', res.ok ? 'public, max-age=120' : 'no-store');
  return new Response(res.body, { status: res.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405, cors);
    try {
      if (url.pathname === '/health') {
        return json({ ok: true, opensky: !!(env.OPENSKY_CLIENT_ID && env.OPENSKY_CLIENT_SECRET), time: new Date().toISOString() }, 200, cors);
      }
      if (url.pathname === '/opensky/states') return await openskyStates(request, url, env, cors);
      if (url.pathname === '/nexrad' || url.pathname.startsWith('/nexrad/')) return await nexrad(request, url, cors);
      if (url.pathname.startsWith('/nwps/')) return await nwps(url, cors);
      return json({ error: 'not found' }, 404, cors);
    } catch (err) {
      return json({ error: err.message || 'proxy error' }, err.status || 502, cors);
    }
  }
};
