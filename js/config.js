// Runtime configuration. Do not put secrets in this committed file.
// GitHub Actions replaces this file in the deployed artifact (CARTO key + proxy URL);
// on the Raspberry Pi, pi/server.js generates it from pi/.env.
window.CARTO_API_KEY = '';

// Add-on weather modules (js/wx/).
//   proxyBase   Cloudflare Worker URL (e.g. 'https://aw-weather-proxy.<you>.workers.dev') or '/api' on the Pi.
//               Holds the OpenSky client secret and relays NEXRAD Level II if S3 blocks the browser.
//               Leave '' to run without it (aircraft falls back to OpenSky's anonymous tier).
//   windDataUrl Optional pre-built leaflet-velocity JSON, '{level}' becomes 'surface' or 'jet'.
window.WX_CONFIG = {
  proxyBase: '',
  windDataUrl: ''
};
