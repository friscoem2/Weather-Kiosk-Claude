# Weather add-ons

Every feature below is **asleep until its button is switched on** and stops fetching when it is switched off.

## Where things live

| Feature | Where | Source |
|---|---|---|
| Super-res reflectivity (`_sr_bref`) | Radar Control → NWS LIVE → **SUPER-RES** | NWS opengeo WMS, selected site |
| Echo tops (`conus_neet_v18`) | Radar Control → NWS LIVE → **ECHO TOPS** | MRMS via opengeo WMS |
| Precip type (`conus_pcpn_typ`) | Radar Control → NWS LIVE → **PRECIP TYPE** | MRMS via opengeo WMS |
| Real Level II | Radar Control → **LEVEL II** tab (REF / VEL / CC / ZDR) | `unidata-nexrad-level2` S3 bucket, decoded in a Web Worker |
| HRRR future radar | Radar Control → **FUTURE** tab (slider + play, REFL / P-TYPE) | Iowa Environmental Mesonet TMS |
| Severe risk areas | OVERLAYS → **SEVERE RISK** (day 1-3, categorical / tornado / wind / hail) | SPC outlooks on mapservices.weather.noaa.gov |
| Fronts & pressure | OVERLAYS → **FRONTS / PRESSURE** | WPC coded surface analysis via api.weather.gov (falls back to the WPC chart service) |
| Wind / jet stream | OVERLAYS → **WIND / JET STREAM** (10 m or 250 mb) | GFS/HRRR via Open-Meteo, animated with leaflet-velocity |
| Lightning | OVERLAYS → **LIGHTNING** | nowCOAST 15-min strike density (NLDN + GLD360) |
| Earthquakes | OVERLAYS → **EARTHQUAKES** (24 h / 7 d / 30 d) | USGS GeoJSON feeds |
| Live aircraft | LAYERS & TOOLS → **LIVE AIRCRAFT** | OpenSky Network via the proxy |
| River hydrographs | Click a river/flood gauge → side panel (stage/flow, 3/7/30 days, table view) | NWPS API (`api.water.noaa.gov/nwps/v1`), drawn natively, no iframe |

The OVERLAYS button in the top bar opens the drawer and shows how many overlays are on.
LIVE products keep the existing LOOP button (echo tops, precip type and super-res loop too).
Clicking a radar marker changes the site for SUPER-RES, VELOCITY, HYDRO CLASS and LEVEL II.

## OpenSky credentials

**Quick test (no proxy):** paste your API client into `js/opensky-credentials.js`. The browser signs in
to OpenSky itself. If OpenSky's auth server refuses calls from a web page, the aircraft panel says the
browser blocked the sign-in (CORS); use the Pi server or the Worker below instead.

**Pi:** `pi/server.js` reads the same file (or `pi/.env`, which wins), proxies OpenSky through `/api`,
and serves `js/opensky-credentials.js` to browsers with the fields blanked.

## Proxy (Pi server or Worker; also a backup path for Level II)

### A. Cloudflare Worker (current GitHub Pages site)

```
cd proxy
cp wrangler.toml.example wrangler.toml
npx wrangler secret put OPENSKY_CLIENT_ID
npx wrangler secret put OPENSKY_CLIENT_SECRET
npx wrangler deploy
```

Then in GitHub → Settings → Secrets and variables → Actions → **Variables**, add
`WX_PROXY_BASE = https://aw-weather-proxy.<you>.workers.dev`. The deploy workflow writes it into
`js/config.js`. Once it works, set `ALLOWED_ORIGINS` in `wrangler.toml` to your Pages origin.

### B. Raspberry Pi (`pi/server.js`, Node 18+, no npm installs)

```
cp pi/.env.example pi/.env      # add OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET / CARTO_API_KEY
node pi/server.js                # http://<pi>:8080
sudo cp pi/aw-weather.service /etc/systemd/system/ && sudo systemctl enable --now aw-weather
```

The Pi server serves the site, generates `js/config.js` with `proxyBase: '/api'`, and exposes
`/api/opensky/states`, `/api/nexrad/…`, `/api/nwps/…` and `/api/health`. Edit the paths/user in the service file
to match where the repo lives.

Both proxies cap each OpenSky query at 25 sq° (1 credit) and cache identical queries for 10 s.

## Notes

- **Level II** shows the newest *complete* volume (usually 4-8 minutes old) and stops downloading
  once the lowest tilts are decoded (about 1 MB of a ~5-15 MB file). It tries S3 directly first and
  uses `proxyBase + /nexrad` if the browser is blocked.
- **Fronts** pips are drawn on the left of the bulletin's point order, the same convention MetPy uses
  for WPC coded bulletins.
- **Wind** samples about 180 grid points over the current view per request. Open-Meteo's free tier
  is for non-commercial use. On the Pi you can point `WIND_DATA_URL` at your own GFS-derived
  leaflet-velocity JSON (`{level}` becomes `surface` or `jet`).
- **River hydrographs** call the NWPS API directly from the browser. If a browser blocks that, the
  panel retries through `proxyBase + /nwps` (Pi or Worker), and as a last resort shows NWPS's static
  hydrograph image. The proxies only pass through `/gauges/<id>`, `/gauges/<id>/stageflow` and its
  `/observed` and `/forecast` sub-paths. An open panel refreshes every 10 minutes.
- **Aircraft** polling pauses while the tab is hidden. Order of preference: proxy → credentials file →
  OpenSky's anonymous tier (400 credits/day).

## Files

```
js/wx/wx-core.js        shared helpers, overlay registry, badge
js/wx/nexrad-decode.js  bzip2 + Archive II + message 31 decoder
js/wx/level2-render.js  polar → Web Mercator rasteriser, color tables
js/wx/level2-worker.js  S3 listing, streaming download, render/sample requests
js/wx/level2.js         LEVEL II mode controller
js/wx/hrrr.js           FUTURE mode
js/wx/overlays.js       severe risk, fronts, lightning, earthquakes
js/wx/wind.js           wind / jet stream
js/wx/aircraft.js       live aircraft
js/wx/hydrograph.js     river gauge hydrograph panel (NWPS API)
proxy/                  Cloudflare Worker
pi/                     Raspberry Pi server + systemd unit
```
