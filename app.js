const BASE = 'https://api-v3.mbta.com';
const API = `${BASE}/vehicles?include=route`;
const POLL_MS = 6000; // 10 requests/min, leaving room for arrivals and alerts under the keyless limit of 20
const TRAIL_POINTS = 10;

// GTFS route_type -> label
const TYPES = { 0: 'Light rail', 1: 'Subway', 2: 'Commuter rail', 3: 'Bus', 4: 'Ferry' };

const vehicles = new Map();
const hidden = new Set();
let selectedId = null;
let following = false;
let cinematic = false;
let pointerDown = false;
let wheelUntil = 0;
let reveal = 1; // how much of each rail line is drawn, 0 to 1
let revealStart = null;
let lastSent = 0;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const FINAL_VIEW = { center: [-71.0589, 42.3581], zoom: 13.8, pitch: 60, bearing: -20 };

const DARK = 'https://tiles.openfreemap.org/styles/dark';
const LIGHT = 'https://tiles.openfreemap.org/styles/positron';
const THEMES = {
  midnight: { style: DARK, building: '#2a2f3d', glow: 0.8, lines: 0.55 },
  neon: { style: DARK, building: '#261450', glow: 1, lines: 0.9 },
  daylight: { style: LIGHT, building: '#d3d8e3', glow: 0.45, lines: 0.75 },
};

// Roughly true sizes in metres per route type. "small" is the shortest length on screen, in pixels.
const SHAPES = {
  0: { cars: 2, length: 22, width: 3, height: 3.6, small: 17 }, // light rail
  1: { cars: 4, length: 19, width: 3.1, height: 3.7, small: 20 }, // subway
  2: { cars: 4, length: 24, width: 3.2, height: 4.2, small: 22 }, // commuter rail
  3: { cars: 1, length: 12, width: 2.8, height: 3.3, small: 12 }, // bus
  4: { cars: 1, length: 32, width: 9, height: 7, small: 18 }, // ferry
};
const DETAIL_ZOOM = 14.5; // wheels and windows are too small to see below this

const railLines = [];
const routeInfo = new Map(); // route id -> attributes, for every route
let focusedRoute = null;
let alertedRoutes = new Set();
let replay = null; // set while the time-lapse is playing (see extras.js)
const busLines = new Map(); // route id -> line features, fetched when a bus is clicked

const $ = (id) => document.getElementById(id);

// Daylight by day, neon in the evening, midnight at night, on Boston's clock
function bostonTheme() {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', hourCycle: 'h23', timeZone: 'America/New_York',
  }).format(new Date()));
  if (hour >= 7 && hour < 17) return 'daylight';
  if (hour >= 17 && hour < 22) return 'neon';
  return 'midnight';
}

const resolveTheme = (choice) => (choice === 'auto' ? bostonTheme() : choice);

let themeChoice = localStorage.getItem('theme');
if (themeChoice !== 'auto' && !THEMES[themeChoice]) themeChoice = 'midnight';
// A shared link carries the view and theme in the address (see share() in extras.js)
function readSharedLink() {
  const q = new URLSearchParams(location.hash.slice(1));
  const [lng, lat, zoom, pitch, bearing] = (q.get('c') || '').split(',').map(Number);
  const valid = [lng, lat, zoom, pitch, bearing].every(Number.isFinite) && Math.abs(lng) <= 180 && Math.abs(lat) <= 85;
  return { q, view: valid ? { center: [lng, lat], zoom, pitch: Math.min(Math.max(pitch, 0), 60), bearing } : null };
}
const shared = readSharedLink();
if (Object.hasOwn(THEMES, shared.q.get('t'))) themeChoice = shared.q.get('t'); // shown, not saved
let theme = resolveTheme(themeChoice);
document.body.dataset.theme = theme;

const map = new maplibregl.Map({
  container: 'map',
  style: THEMES[theme].style,
  // Start high above the city so the intro can fly down into it
  ...(shared.view || (reducedMotion ? FINAL_VIEW : { center: [-71.0589, 42.3581], zoom: 10.3, pitch: 0, bearing: 35 })),
  antialias: true,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');

const pulseEl = document.createElement('div');
pulseEl.className = 'pulse';
const pulse = new maplibregl.Marker({ element: pulseEl });

const collection = (features) => ({ type: 'FeatureCollection', features });

function addLayers() {
  const look = THEMES[theme];
  // Buildings rise out of the ground as you zoom in
  const rise = (property, fallback) =>
    ['interpolate', ['linear'], ['zoom'], 13, 0, 13.8, ['coalesce', ['get', property], fallback]];

  map.addLayer({
    id: '3d-buildings',
    source: 'openmaptiles',
    'source-layer': 'building',
    type: 'fill-extrusion',
    minzoom: 13,
    paint: {
      'fill-extrusion-color': look.building,
      'fill-extrusion-height': rise('render_height', 8),
      'fill-extrusion-base': rise('render_min_height', 0),
      'fill-extrusion-opacity': 0.75,
    },
  });

  for (const id of ['routes', 'trails', 'vehicles', 'bodies']) {
    map.addSource(id, { type: 'geojson', data: collection([]) });
  }

  // Amber halo under lines that have a disruption
  map.addLayer({
    id: 'alert-lines',
    type: 'line',
    source: 'routes',
    filter: ['==', ['get', 'alerted'], true],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#fbbf24',
      'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 16, 18],
      'line-blur': 4,
      'line-opacity': 0.45,
    },
  });
  map.addLayer({
    id: 'routes',
    type: 'line',
    source: 'routes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['interpolate', ['linear'], ['zoom'],
        10, ['case', ['get', 'focused'], 4, 1.5], 16, ['case', ['get', 'focused'], 12, 5]],
      'line-opacity': look.lines,
      'line-blur': theme === 'neon' ? 1.5 : 0,
    },
  });
  map.addLayer({
    id: 'trails',
    type: 'line',
    source: 'trails',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': 3, 'line-opacity': 0.5 },
  });
  addStationLayers();
  map.addLayer({
    id: 'glow',
    type: 'circle',
    source: 'vehicles',
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 7, 16, 24],
      'circle-blur': 1,
      'circle-opacity': look.glow,
    },
  });
  map.addLayer({
    id: 'bodies',
    type: 'fill-extrusion',
    source: 'bodies',
    paint: {
      'fill-extrusion-color': ['get', 'color'],
      'fill-extrusion-base': ['get', 'base'],
      'fill-extrusion-height': ['get', 'height'],
      'fill-extrusion-vertical-gradient': false,
    },
  });
}

// Neon reuses the dark base map and repaints it
function paintNeon() {
  for (const layer of map.getStyle().layers) {
    const source = layer['source-layer'];
    if (layer.id === 'background') map.setPaintProperty(layer.id, 'background-color', '#0c0420');
    else if (layer.type === 'fill' && source === 'water') map.setPaintProperty(layer.id, 'fill-color', '#082a4d');
    else if (layer.type === 'fill' && source === 'building') map.setPaintProperty(layer.id, 'fill-color', '#1d0f3d');
    else if (layer.type === 'line' && source === 'transportation' && !layer.id.startsWith('railway')) {
      const big = /major|motorway/.test(layer.id) && !layer.id.includes('casing');
      map.setPaintProperty(layer.id, 'line-color', big ? '#6b2478' : '#2a1750');
    }
  }
}

function setTheme(choice) {
  themeChoice = choice;
  localStorage.setItem('theme', choice);
  for (const button of document.querySelectorAll('[data-choice]')) {
    button.setAttribute('aria-pressed', button.dataset.choice === choice);
  }
  const next = resolveTheme(choice);
  if (next === theme) return;
  theme = next;
  document.body.dataset.theme = theme;
  map.setStyle(THEMES[theme].style, { diff: false }); // 'style.load' adds our layers back
}

// Google encoded polyline -> [[lng, lat], ...]
function decode(str) {
  const points = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      byte = str.charCodeAt(i++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lng += next();
    points.push([lng / 1e5, lat / 1e5]);
  }
  return points;
}

async function getJSON(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(res.status === 429 ? 'rate limited' : `HTTP ${res.status}`);
  return res.json();
}

// One line per typical route pattern, for the given route ids
async function fetchLines(routes) {
  const ids = routes.map((r) => encodeURIComponent(r.id)).join(',');
  const json = await getJSON(`${BASE}/route_patterns?filter%5Broute%5D=${ids}&include=representative_trip.shape`);
  const included = new Map(json.included.map((x) => [`${x.type}:${x.id}`, x]));
  const info = new Map(routes.map((r) => [r.id, r.attributes]));
  const features = [];

  for (const pattern of json.data) {
    if (pattern.attributes.typicality !== 1) continue; // skip detours and rare variants
    const trip = included.get(`trip:${pattern.relationships.representative_trip.data.id}`);
    const shape = included.get(`shape:${trip?.relationships.shape.data?.id}`);
    if (!shape) continue;
    const route = info.get(pattern.relationships.route.data.id);
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: decode(shape.attributes.polyline) },
      properties: { color: `#${route.color}`, type: route.type, routeId: pattern.relationships.route.data.id },
    });
  }
  return features;
}

function drawRoutes() {
  if (!map.getSource('routes')) return; // a theme is still loading
  const v = vehicles.get(selectedId);
  const bus = [...new Set([v?.routeId, focusedRoute])].flatMap((id) => busLines.get(id) || []);
  const rail = reveal >= 1 ? railLines : railLines.map((f) => {
    const all = f.geometry.coordinates;
    const coordinates = all.slice(0, Math.max(2, Math.ceil(all.length * reveal)));
    return { ...f, geometry: { type: 'LineString', coordinates } };
  });
  const shown = [...rail, ...bus].filter((f) => !hidden.has(f.properties.type)).map((f) => {
    const { routeId } = f.properties;
    const flags = { alerted: alertedRoutes.has(routeId), focused: routeId === focusedRoute };
    return { ...f, properties: { ...f.properties, ...flags } };
  });
  map.getSource('routes').setData(collection(shown));
}

async function loadRailLines() {
  try {
    if (!routeInfo.size) {
      const { data } = await getJSON(`${BASE}/routes`);
      for (const r of data) routeInfo.set(r.id, r.attributes);
    }
    const rail = [...routeInfo].filter(([, a]) => a.type !== 3).map(([id, attributes]) => ({ id, attributes }));
    railLines.push(...(await fetchLines(rail)));
    if (!reducedMotion) {
      reveal = 0;
      revealStart = performance.now();
    }
    drawRoutes();
  } catch {
    setTimeout(loadRailLines, 10000);
  }
}

async function loadBusLine(routeId) {
  const attributes = routeInfo.get(routeId);
  if (busLines.has(routeId) || attributes?.type !== 3) return;
  try {
    busLines.set(routeId, await fetchLines([{ id: routeId, attributes }]));
    drawRoutes();
  } catch {
    // no line this time; clicking the bus again retries
  }
}

function position(v, now) {
  const t = Math.min((now - v.start) / POLL_MS, 1);
  return [v.from[0] + (v.to[0] - v.from[0]) * t, v.from[1] + (v.to[1] - v.from[1]) * t];
}

// Compass direction from one [lng, lat] to another, in degrees
function heading(from, to) {
  const east = (to[0] - from[0]) * Math.cos((from[1] * Math.PI) / 180);
  return ((Math.atan2(east, to[1] - from[1]) * 180) / Math.PI + 360) % 360;
}

function ingest(json) {
  const routes = new Map((json.included || []).map((r) => [r.id, r.attributes]));
  const now = performance.now();
  const seen = new Set();

  for (const item of json.data) {
    const a = item.attributes;
    if (a.latitude == null || a.longitude == null) continue;
    const routeId = item.relationships.route?.data?.id;
    const route = routes.get(routeId) || {};
    const next = [a.longitude, a.latitude];
    let old = vehicles.get(item.id);
    // After a pause (a hidden tab) or a big jump, start fresh instead of drawing a line across the city
    if (old && (now - old.start > 20000 || Math.hypot(next[0] - old.to[0], next[1] - old.to[1]) > 0.015)) old = undefined;
    seen.add(item.id);

    const trail = old ? old.trail : [];
    const last = trail[trail.length - 1];
    if (old && (!last || last[0] !== old.to[0] || last[1] !== old.to[1])) trail.push(old.to);
    if (trail.length > TRAIL_POINTS) trail.shift();

    const moved = old && (old.to[0] !== next[0] || old.to[1] !== next[1]);
    const bearing = a.bearing ?? (moved ? heading(old.to, next) : old?.bearing ?? 0);

    vehicles.set(item.id, {
      bearing,
      id: item.id,
      from: old ? position(old, now) : next,
      to: next,
      start: now,
      trail,
      routeId,
      type: route.type ?? 3,
      color: route.color ? `#${route.color}` : '#9ca3af',
      name: route.short_name ? `Route ${route.short_name}` : route.long_name || routeId || 'Unassigned',
      destination: route.direction_destinations?.[a.direction_id] || '',
      label: a.label || item.id,
      state: (a.current_status || '').replaceAll('_', ' ').toLowerCase(),
      speed: a.speed, // metres per second
      occupancy: a.occupancy_status,
      cars: a.carriages || [],
    });
  }

  for (const id of vehicles.keys()) if (!seen.has(id)) vehicles.delete(id);
}

// Builds a vehicle out of extruded blocks, nose toward its heading
function model(v, [lng, lat], detailed) {
  const shape = SHAPES[v.type] || SHAPES[3];
  const zoom = map.getZoom();
  const cos = Math.cos((lat * Math.PI) / 180);
  const metresPerPixel = (40075016 * cos) / (512 * 2 ** zoom);
  const total = shape.cars * shape.length;
  // Enlarged enough to see when zoomed out; up close a fixed size, so it grows with the city
  const boost = Math.min(Math.max(1 + (zoom - 13) * 0.3, 1), 2); // bigger on screen as you zoom in
  const scale = Math.max(1.5, (shape.small * boost * metresPerPixel) / total);
  const sin = Math.sin((v.bearing * Math.PI) / 180);
  const cosB = Math.cos((v.bearing * Math.PI) / 180);

  const selected = v.id === selectedId;
  const paint = selected ? (theme === 'daylight' ? '#111827' : '#ffffff') : v.color;
  const height = shape.height * scale * (selected ? 1.25 : 1);
  const width = shape.width * scale;
  const parts = [];

  // One block: centre and size along the vehicle in metres, bottom and top as shares of its height
  const block = (centre, length, across, bottom, top, color, nose = 0, tail = 0) => {
    const front = centre + length / 2;
    const back = centre - length / 2;
    const side = across / 2;
    const outline = [
      [front, side * (nose ? 0.45 : 1)],
      [front - nose, side],
      [back + tail, side],
      [back, side * (tail ? 0.45 : 1)],
      [back, -side * (tail ? 0.45 : 1)],
      [back + tail, -side],
      [front - nose, -side],
      [front, -side * (nose ? 0.45 : 1)],
    ];
    const ring = outline.map(([f, r]) => [
      lng + (r * cosB + f * sin) / (111320 * cos),
      lat + (f * cosB - r * sin) / 110540,
    ]);
    ring.push(ring[0]);
    parts.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: { id: v.id, color, base: height * bottom, height: height * top },
    });
  };

  // Zoomed out: one solid shape per vehicle
  if (!detailed) {
    block(0, total * scale, width * 1.4, 0, 1, paint, width * 0.8);
    return parts;
  }

  const glass = '#1e293b';
  const wheel = '#05070a';
  const trim = '#e2e8f0';

  if (v.type === 4) {
    const length = shape.length * scale;
    block(0, length, width, 0, 0.3, paint, length * 0.3);
    block(-length * 0.05, length * 0.75, width * 0.86, 0.3, 0.36, trim, length * 0.2);
    block(-length * 0.1, length * 0.5, width * 0.7, 0.36, 0.55, trim);
    block(-length * 0.1, length * 0.48, width * 0.72, 0.55, 0.68, glass);
    block(-length * 0.12, length * 0.44, width * 0.66, 0.68, 0.76, trim);
    block(-length * 0.22, length * 0.08, width * 0.22, 0.76, 1, paint);
    return parts;
  }

  const car = shape.length * scale;
  for (let i = 0; i < shape.cars; i += 1) {
    const centre = ((shape.cars - 1) / 2 - i) * car;
    const length = car * (shape.cars > 1 ? 0.94 : 1); // gap between train cars
    const nose = shape.cars > 1 && i === 0 ? width * 0.7 : 0;
    const tail = shape.cars > 1 && i === shape.cars - 1 ? width * 0.7 : 0;
    for (const end of [-0.3, 0.3]) block(centre + end * length, length * 0.16, width * 1.08, 0, 0.22, wheel);
    block(centre, length, width, 0.14, 0.5, paint, nose, tail);
    block(centre, length * 0.985, width * 0.95, 0.5, 0.76, glass, nose, tail);
    for (const pillar of [-0.25, 0, 0.25]) block(centre + pillar * length, length * 0.03, width * 0.99, 0.5, 0.76, paint);
    block(centre, length, width, 0.76, 0.9, paint, nose, tail);
    block(centre, length * 0.55, width * 0.62, 0.9, 1, trim);
  }
  return parts;
}

function draw(now) {
  if (!map.getSource('bodies')) return;
  // Wait for the last update to render: sending data faster than that leaves stale shapes on screen.
  // The time limit stops a constantly moving camera from freezing the vehicles.
  const ready = ['vehicles', 'bodies', 'trails'].every((id) => map.isSourceLoaded(id));
  if (!ready && now - lastSent < 600) return;
  lastSent = now;

  // Detail only what is on screen: hundreds of extra blocks elsewhere would slow the map
  const detail = map.getZoom() >= DETAIL_ZOOM;
  const view = map.getBounds();
  const points = [];
  const bodies = [];
  const trails = [];

  for (const v of replay ? replayVehicles(now) : vehicles.values()) {
    if (hidden.has(v.type)) continue;
    const here = position(v, now);
    points.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: here },
      properties: { id: v.id, color: v.color },
    });
    bodies.push(...model(v, here, detail && view.contains(here)));
    if (v.trail.length) {
      trails.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [...v.trail, here] },
        properties: { color: v.color },
      });
    }
  }

  map.getSource('vehicles').setData(collection(points));
  map.getSource('bodies').setData(collection(bodies));
  map.getSource('trails').setData(collection(trails));
}

// Runs every frame: the pulse ring, follow camera and cinematic orbit
function moveCamera(now, elapsed) {
  const v = vehicles.get(selectedId);
  const here = v && !hidden.has(v.type) ? position(v, now) : null;
  if (here) pulse.setLngLat(here).addTo(map);
  else pulse.remove();

  if (pointerDown || now < wheelUntil || map.isEasing()) return;
  const view = {};
  if (following && here) view.center = here;
  if (cinematic && !reducedMotion) view.bearing = map.getBearing() + elapsed * 0.004;
  if (Object.keys(view).length) map.jumpTo(view);
}

function setCinematic(on) {
  if (cinematic === on) return;
  cinematic = on;
  document.body.classList.toggle('cinematic', on);
  if (on) map.easeTo({ pitch: 60, zoom: Math.max(map.getZoom(), 14), duration: reducedMotion ? 0 : 1500 });
}

// Count smoothly from the number on screen to the new one
const counting = new Map();
function countTo(el, to) {
  cancelAnimationFrame(counting.get(el));
  const from = Number(el.textContent) || 0;
  if (from === to) return;
  if (reducedMotion || document.hidden) {
    el.textContent = to;
    return;
  }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(Math.max((now - start) / 700, 0), 1);
    el.textContent = Math.round(from + (to - from) * (1 - (1 - t) ** 3));
    if (t < 1) counting.set(el, requestAnimationFrame(step));
  };
  counting.set(el, requestAnimationFrame(step));
}

function renderPanel() {
  const list = replay ? replay.list : [...vehicles.values()];
  const counts = {};
  for (const v of list) counts[v.type] = (counts[v.type] || 0) + 1;
  for (const type of Object.keys(TYPES)) countTo($(`n-${type}`), counts[type] || 0);
  countTo($('total'), list.filter((v) => !hidden.has(v.type)).length);
}

function renderCard() {
  const v = vehicles.get(selectedId);
  $('card').hidden = !v;
  if (!v) return;
  $('card-title').textContent = v.name;
  $('card').style.borderTopColor = v.color;
  $('card-dest').textContent = v.destination ? `To ${v.destination}` : '';
  $('card-label').textContent = v.label;
  $('card-state').textContent = v.state || 'unknown';
  $('card-speed').textContent = v.speed == null ? 'not reported' : `${Math.round(v.speed * 3.6)} km/h`;
  $('follow').setAttribute('aria-pressed', following);
  renderCrowding(v);
}

function select(id) {
  if (id) closeSheet();
  selectedId = id;
  following = false;
  renderCard();
  drawRoutes();
  const v = vehicles.get(id);
  if (v?.type === 3 && v.routeId) loadBusLine(v.routeId);
}

async function poll() {
  if (!document.hidden) {
    try {
      const res = await fetch(API, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(res.status === 429 ? 'rate limited' : `HTTP ${res.status}`);
      ingest(await res.json());
      recordSample();
      applyShared();
      renderStats();
      renderPanel();
      renderCard();
      renderRoute();
      $('status').textContent = `Updated ${new Date().toLocaleTimeString()} · Data: MBTA`;
    } catch (err) {
      $('status').textContent = `Feed unavailable (${err.message}). Retrying…`;
    }
  }
  setTimeout(poll, POLL_MS);
}

for (const [type, name] of Object.entries(TYPES)) {
  const label = document.createElement('label');
  label.innerHTML = `<input type="checkbox" data-type="${type}" checked> ${name} <span class="n" id="n-${type}">0</span>`;
  label.querySelector('input').addEventListener('change', (e) => {
    if (e.target.checked) hidden.delete(Number(type));
    else hidden.add(Number(type));
    renderPanel();
    drawRoutes();
  });
  $('filters').append(label);
}

$('close').addEventListener('click', () => select(null));
$('follow').addEventListener('click', () => {
  following = !following;
  const v = vehicles.get(selectedId);
  if (following && v) map.easeTo({ center: position(v, performance.now()), zoom: 16 });
  renderCard();
});
map.on('dragstart', () => { following = false; renderCard(); });

map.on('click', (e) => {
  if (replay || !map.getLayer('bodies')) return;
  const [hit] = map.queryRenderedFeatures(e.point, { layers: ['bodies', 'glow'] });
  if (hit) select(hit.properties.id);
  else openStationAt(e.point);
});
for (const layer of ['bodies', 'glow', 'stations']) {
  map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
}

// Touching the map takes the camera back from follow and cinematic mode
const surface = map.getCanvasContainer();
surface.addEventListener('pointerdown', () => { pointerDown = true; setCinematic(false); });
window.addEventListener('pointerup', () => { pointerDown = false; });
window.addEventListener('pointercancel', () => { pointerDown = false; });
surface.addEventListener('wheel', () => { wheelUntil = performance.now() + 400; setCinematic(false); }, { passive: true });

for (const button of document.querySelectorAll('[data-choice]')) {
  button.setAttribute('aria-pressed', button.dataset.choice === themeChoice);
  button.addEventListener('click', () => setTheme(button.dataset.choice));
}
setInterval(() => { if (themeChoice === 'auto') setTheme('auto'); }, 60000);

$('cinematic').addEventListener('click', () => setCinematic(true));
$('exit-cinematic').addEventListener('click', () => setCinematic(false));
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (cinematic) {
    setCinematic(false);
  } else if (replay) {
    exitReplay();
  } else {
    select(null);
    closeSheet();
  }
});

map.on('style.load', () => {
  addLayers();
  if (theme === 'neon') paintNeon();
  drawRoutes();
});

map.once('load', () => {
  poll();
  loadRailLines();
  if (!reducedMotion && !shared.view) map.easeTo({ ...FINAL_VIEW, duration: 6000 });

  let lastDraw = 0;
  let lastFrame = performance.now();
  const frame = (now) => {
    moveCamera(now, Math.min(now - lastFrame, 100));
    lastFrame = now;
    if (revealStart !== null) {
      reveal = Math.min(Math.max((now - revealStart) / 2500, 0), 1);
      if (reveal === 1 || !map.getSource('routes') || map.isSourceLoaded('routes')) drawRoutes();
      if (reveal === 1) revealStart = null;
    }
    if (now - lastDraw > 50) { draw(now); lastDraw = now; } // ~20 fps is smooth enough
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
});
