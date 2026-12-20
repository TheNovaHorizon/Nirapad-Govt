// Optional base map for the control room (architecture section 16). Off unless config/basemap.json enables it.
// MapLibre (CSP build) and PMTiles are vendored under /shared/vendor/ and loaded from this origin only, so the
// strict Content-Security-Policy still holds. No tiles ship with the build. Every unit is also listed as a
// keyboard-operable button, so the map is never the only way to reach a unit.
const VENDOR = '/shared/vendor';
let libraries = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = false;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('failed to load ' + src));
    document.head.appendChild(s);
  });
}

function loadLibraries() {
  if (libraries) return libraries;
  libraries = (async () => {
    if (!document.querySelector('link[data-vendor="maplibre"]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${VENDOR}/maplibre/maplibre-gl.css`;
      link.dataset.vendor = 'maplibre';
      document.head.appendChild(link);
    }
    if (!window.maplibregl) await loadScript(`${VENDOR}/maplibre/maplibre-gl-csp.js`);
    if (!window.pmtiles) await loadScript(`${VENDOR}/pmtiles/pmtiles.js`);
    window.maplibregl.setWorkerUrl(`${VENDOR}/maplibre/maplibre-gl-csp-worker.js`);
    if (!window.__nirapadPmtilesRegistered) {
      window.maplibregl.addProtocol('pmtiles', new window.pmtiles.Protocol().tile);
      window.__nirapadPmtilesRegistered = true;
    }
    return window.maplibregl;
  })().catch((err) => {
    libraries = null;
    throw err;
  });
  return libraries;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/**
 * @param {HTMLElement} host
 * @param {Array<{unit_id:string,name:string,lat:number,lon:number}>} units with coordinates
 * @param {{config:object, onSelect?:(id:string)=>void, levelOf?:(u:object)=>string|null, levelWord?:(l:string|null)=>string, t?:(k:string,d:string)=>string}} opts
 */
export async function mountBaseMap(host, units, { config, onSelect, levelOf = () => null, levelWord = (l) => l || '', t = (k, d) => d }) {
  const maplibregl = await loadLibraries();
  host.textContent = '';

  const region = document.createElement('div');
  region.className = 'basemap';
  region.style.height = '420px';
  region.style.maxWidth = '100%';
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', t('map.label', 'Map of units by level'));
  host.appendChild(region);

  const features = units.map((u) => {
    const lv = levelOf(u);
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [u.lon, u.lat] },
      properties: { unit_id: u.unit_id, name: u.name, level: lv || 'none', color: lv ? cssVar(`--c-level-${lv.toLowerCase()}`) : cssVar('--c-border') },
    };
  });

  const style = {
    version: 8,
    sources: { units: { type: 'geojson', data: { type: 'FeatureCollection', features } } },
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': cssVar('--c-surface') || '#ffffff' } }],
  };
  if (config.pmtiles_url) style.sources.base = { type: 'vector', url: `pmtiles://${config.pmtiles_url}`, attribution: config.attribution || '' };
  // Same-origin GeoJSON base layer (for example the Natural Earth land outline in basemap/SOURCE.md). It is drawn under the unit points.
  if (config.geojson_url) {
    style.sources.land = { type: 'geojson', data: config.geojson_url, attribution: config.attribution || '' };
    style.layers.push({ id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': cssVar('--c-border') || '#d9d9d9', 'fill-opacity': 0.5 } });
  }
  for (const layer of config.layers || []) style.layers.push(layer);
  style.layers.push({
    id: 'unit-points',
    type: 'circle',
    source: 'units',
    paint: { 'circle-radius': 9, 'circle-color': ['get', 'color'], 'circle-stroke-color': cssVar('--c-text') || '#000000', 'circle-stroke-width': 1.5 },
  });

  const map = new maplibregl.Map({ container: region, style, center: [0, 0], zoom: 1 });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  // Redraw when the card changes size (layout change, window resize, rotation); otherwise the canvas keeps its old size.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => map.resize()).observe(region);
  if (units.length) {
    const lons = units.map((u) => u.lon);
    const lats = units.map((u) => u.lat);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 40, maxZoom: 12, animate: false });
  }
  map.on('click', 'unit-points', (e) => {
    if (onSelect) onSelect(e.features[0].properties.unit_id);
  });
  map.on('mouseenter', 'unit-points', () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'unit-points', () => {
    map.getCanvas().style.cursor = '';
  });

  const list = document.createElement('ul');
  list.className = 'unit-list';
  list.setAttribute('aria-label', t('map.list', 'Units on the map'));
  for (const u of units) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = `${u.name}: ${levelWord(levelOf(u))}`;
    btn.dataset.unit = u.unit_id; // keyboard route to each unit (the canvas markers cannot take focus)
    btn.addEventListener('click', () => {
      if (onSelect) onSelect(u.unit_id);
    });
    li.appendChild(btn);
    list.appendChild(li);
  }
  host.appendChild(list);
  return { map, remove: () => map.remove() };
}
