#!/usr/bin/env node
/*
 * AW Weather — Raspberry Pi server (Node 18+, no npm dependencies)
 *
 * Serves the map from the project folder and the same API the Cloudflare Worker provides:
 *   GET /api/health
 *   GET /api/opensky/states?lamin=&lomin=&lamax=&lomax=[&extended=1]
 *   GET /api/nexrad/<path>?<query>        (NEXRAD Level II bucket pass-through)
 *   GET /api/nwps/gauges/<lid>[/stageflow[/observed|/forecast]]  (NWPS river gauge API pass-through)
 *   GET /js/config.js                     (generated from env so keys stay out of git)
 *
 * Configure with environment variables or pi/.env:
 *   PORT=8080  HOST=0.0.0.0
 *   OPENSKY_CLIENT_ID=...  OPENSKY_CLIENT_SECRET=...
 *   CARTO_API_KEY=...      (optional, dark basemap)
 *   WIND_DATA_URL=         (optional, e.g. /data/wind-{level}.json)
 *   MAX_AREA_SQDEG=25  CACHE_SECONDS=10
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const ROOT = path.resolve(__dirname, '..');
const CREDS_FILE = path.join(ROOT, 'js', 'opensky-credentials.js');
loadDotEnv(path.join(__dirname, '.env'));
loadCredentialsFile(CREDS_FILE);

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN_URL = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const STATES_URL = 'https://opensky-network.org/api/states/all';
const NEXRAD_BUCKET = 'https://unidata-nexrad-level2.s3.amazonaws.com';
const NWPS_API = 'https://api.water.noaa.gov/nwps/v1';
const NWPS_PATH = /^\/gauges\/[A-Za-z0-9]{3,15}(\/stageflow(\/(observed|forecast))?)?$/;
const MAX_AREA = Number(process.env.MAX_AREA_SQDEG) || 25;
const CACHE_MS = (Number(process.env.CACHE_SECONDS) || 10) * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8'
};

let tokenCache = { token: null, expires: 0 };
const statesCache = new Map();

function loadDotEnv(file) {
  try {
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach(line => {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) return;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    });
  } catch (e) { /* no .env file */ }
}

// Use js/opensky-credentials.js when pi/.env does not set the OpenSky client.
function loadCredentialsFile(file) {
  if (process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET) return;
  try {
    const text = fs.readFileSync(file, 'utf8');
    const id = /clientId\s*:\s*['"]([^'"]*)['"]/.exec(text);
    const secret = /clientSecret\s*:\s*['"]([^'"]*)['"]/.exec(text);
    if (id && id[1] && secret && secret[1]) {
      process.env.OPENSKY_CLIENT_ID = id[1];
      process.env.OPENSKY_CLIENT_SECRET = secret[1];
    }
  } catch (e) { /* file is optional */ }
}

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, headers || {}));
  res.end(body);
}

function sendJson(res, status, obj, headers) {
  send(res, status, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {}));
}

async function getToken(forceNew) {
  const id = process.env.OPENSKY_CLIENT_ID, secret = process.env.OPENSKY_CLIENT_SECRET;
  if (!id || !secret) throw Object.assign(new Error('OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET are not set'), { status: 500 });
  if (!forceNew && tokenCache.token && Date.now() < tokenCache.expires - 60000) return tokenCache.token;
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret })
  });
  if (!r.ok) throw Object.assign(new Error('OpenSky token request failed (HTTP ' + r.status + ')'), { status: r.status === 401 ? 401 : 502 });
  const data = await r.json();
  tokenCache = { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 1800) * 1000 };
  return tokenCache.token;
}

async function openskyStates(url, res) {
  const n = k => Number(url.searchParams.get(k));
  const box = { lamin: n('lamin'), lomin: n('lomin'), lamax: n('lamax'), lomax: n('lomax') };
  if (![box.lamin, box.lomin, box.lamax, box.lomax].every(Number.isFinite)) return sendJson(res, 400, { error: 'lamin, lomin, lamax and lomax are required' });
  if (box.lamin >= box.lamax || box.lomin >= box.lomax) return sendJson(res, 400, { error: 'bounding box is inverted' });
  const area = (box.lamax - box.lamin) * (box.lomax - box.lomin);
  if (area > MAX_AREA) return sendJson(res, 400, { error: 'bounding box is ' + area.toFixed(1) + ' sq deg; limit is ' + MAX_AREA });
  const extended = url.searchParams.get('extended') === '1';
  const key = [box.lamin, box.lomin, box.lamax, box.lomax].map(v => v.toFixed(2)).join(',') + (extended ? 'x' : '');
  const hit = statesCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return send(res, 200, hit.body, Object.assign({}, hit.headers, { 'X-Cache': 'HIT' }));

  const qs = new URLSearchParams({ lamin: String(box.lamin), lomin: String(box.lomin), lamax: String(box.lamax), lomax: String(box.lomax) });
  if (extended) qs.set('extended', '1');
  let token = await getToken(false);
  let r = await fetch(STATES_URL + '?' + qs, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 401) {
    token = await getToken(true);
    r = await fetch(STATES_URL + '?' + qs, { headers: { Authorization: 'Bearer ' + token } });
  }
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  ['x-rate-limit-remaining', 'x-rate-limit-retry-after-seconds'].forEach(h => {
    const v = r.headers.get(h);
    if (v != null) headers[h.replace(/(^|-)\w/g, c => c.toUpperCase())] = v;
  });
  const body = await r.text();
  if (r.ok) {
    statesCache.set(key, { at: Date.now(), body, headers });
    if (statesCache.size > 200) statesCache.delete(statesCache.keys().next().value);
  }
  send(res, r.status, body, Object.assign(headers, { 'X-Cache': 'MISS' }));
}

async function nexrad(url, req, res) {
  const rest = url.pathname.replace(/^\/api\/nexrad/, '') || '/';
  if (rest.includes('..')) return sendJson(res, 400, { error: 'bad path' });
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const r = await fetch(NEXRAD_BUCKET + rest + url.search, { headers });
  const out = { 'Cache-Control': rest === '/' ? 'no-store' : 'public, max-age=3600' };
  ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'].forEach(h => {
    const v = r.headers.get(h);
    if (v != null) out[h] = v;
  });
  res.writeHead(r.status, out);
  if (!r.body) return res.end();
  const stream = Readable.fromWeb(r.body);
  req.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// Only the gauge endpoints the hydrograph uses, so this can't be used as an open proxy.
async function nwps(url, res) {
  const rest = url.pathname.replace(/^\/api\/nwps/, '');
  if (!NWPS_PATH.test(rest)) return sendJson(res, 400, { error: 'unsupported NWPS path' });
  const r = await fetch(NWPS_API + rest, { headers: { Accept: 'application/json' } });
  const body = Buffer.from(await r.arrayBuffer());
  send(res, r.status, body, {
    'Content-Type': r.headers.get('content-type') || 'application/json; charset=utf-8',
    'Cache-Control': r.ok ? 'public, max-age=120' : 'no-store'
  });
}

function configJs() {
  const cfg = { proxyBase: '/api', windDataUrl: process.env.WIND_DATA_URL || '' };
  return '// Generated by pi/server.js\n' +
    'window.CARTO_API_KEY = ' + JSON.stringify(process.env.CARTO_API_KEY || '') + ';\n' +
    'window.WX_CONFIG = ' + JSON.stringify(cfg) + ';\n';
}

function serveStatic(url, res) {
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) return send(res, 403, 'Forbidden');
  const relParts = path.relative(ROOT, file).split(path.sep);
  if (relParts.some(p => p.startsWith('.') && p !== '.') || relParts[0] === 'pi' || relParts[0] === 'proxy') return send(res, 404, 'Not found');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' || file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300'
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, opensky: !!(process.env.OPENSKY_CLIENT_ID && process.env.OPENSKY_CLIENT_SECRET), time: new Date().toISOString() });
    }
    if (url.pathname === '/api/opensky/states') return await openskyStates(url, res);
    if (url.pathname === '/api/nexrad' || url.pathname.startsWith('/api/nexrad/')) return await nexrad(url, req, res);
    if (url.pathname.startsWith('/api/nwps/')) return await nwps(url, res);
    if (url.pathname === '/js/config.js') return send(res, 200, configJs(), { 'Content-Type': 'text/javascript; charset=utf-8' });
    // The Pi proxies OpenSky itself, so browsers never need the client secret.
    if (url.pathname === '/js/opensky-credentials.js') {
      return send(res, 200, '// Served blank by pi/server.js; OpenSky goes through /api.\nwindow.OPENSKY_CREDENTIALS = { clientId: \'\', clientSecret: \'\' };\n', { 'Content-Type': 'text/javascript; charset=utf-8' });
    }
    return serveStatic(url, res);
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.status || 502, { error: err.message || 'server error' });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log('AW Weather serving ' + ROOT + ' on http://' + HOST + ':' + PORT);
  console.log('OpenSky credentials: ' + (process.env.OPENSKY_CLIENT_ID ? 'loaded' : 'missing (aircraft will fail)'));
});
