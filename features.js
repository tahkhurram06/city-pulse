// Stations and arrivals, search, service alerts, crowding and "near me".
// Loaded after app.js and shares its globals.

const ARRIVALS_MS = 20000;
const ALERTS_MS = 60000;
const DOWNTOWN = [-71.0589, 42.3581];

const stations = new Map(); // id -> { id, name, lngLat }
let alerts = [];
let sheet = null; // what the side sheet is showing

// Build elements with text only, so nothing from the feed is ever parsed as HTML
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c != null));
  return node;
}

function listButton(className, onClick, ...children) {
  const button = el('button', `row ${className}`, ...children);
  button.addEventListener('click', onClick);
  return button;
}

function routeLabel(id) {
  const r = routeInfo.get(id);
  if (!r) return id;
  if (r.type === 3) return r.short_name || id;
  if (id.startsWith('Green-')) return `Green ${id.slice(6)}`;
  return r.long_name.replace(/ (Line|Ferry)$/, '');
}

function badge(id) {
  const r = routeInfo.get(id);
  const node = el('span', 'badge', routeLabel(id));
  if (r) {
    node.style.background = `#${r.color}`;
    node.style.color = `#${r.text_color}`;
  }
  return node;
}

function metres(a, b) {
  const east = (b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot(east, (b[1] - a[1]) * 110540);
}

// ---- side sheet ----

function openSheet(next, title, subtitle = '') {
  select(null);
  if (innerWidth <= 600) setCollapsed(true);
  sheet = next;
  focusedRoute = next.type === 'route' ? next.id : null;
  $('sheet-title').textContent = title;
  $('sheet-sub').textContent = subtitle;
  $('sheet-body').replaceChildren(el('p', 'muted', 'Loading…'));
  $('sheet').hidden = false;
  drawRoutes();
}

function closeSheet() {
  if (!sheet) return;
  sheet = null;
  focusedRoute = null;
  $('sheet').hidden = true;
  meMarker.remove();
  drawRoutes();
}

const fillSheet = (...nodes) => $('sheet-body').replaceChildren(...nodes);

// ---- camera ----

function flyTo(lngLat, zoom = 15.5) {
  setCinematic(false);
  following = false;
  map.flyTo({ center: lngLat, zoom, pitch: 55, duration: 1800 });
}

function showType(type) {
  if (hidden.has(type)) document.querySelector(`#filters input[data-type="${type}"]`)?.click();
}

// ---- stations and arrivals ----

function stationFeatures() {
  return collection([...stations.values()].map((s) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: s.lngLat },
    properties: { id: s.id, name: s.name },
  })));
}

function addStationLayers() {
  const light = theme === 'daylight';
  map.addSource('stations', { type: 'geojson', data: stationFeatures() });
  map.addLayer({
    id: 'stations',
    type: 'circle',
    source: 'stations',
    minzoom: 11.5,
    paint: {
      'circle-color': light ? '#ffffff' : '#10131a',
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 11.5, 2, 16, 7],
      'circle-stroke-color': light ? '#374151' : '#e2e8f0',
      'circle-stroke-width': 1.5,
    },
  });
  map.addLayer({
    id: 'station-names',
    type: 'symbol',
    source: 'stations',
    minzoom: 14.5,
    layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, 1.2] },
    paint: {
      'text-color': light ? '#111827' : '#f1f5f9',
      'text-halo-color': light ? '#ffffff' : '#000000',
      'text-halo-width': 1.5,
    },
  });
}

async function loadStations() {
  try {
    const { data } = await getJSON(`${BASE}/stops?filter%5Blocation_type%5D=1`);
    for (const s of data) {
      const { name, longitude, latitude } = s.attributes;
      stations.set(s.id, { id: s.id, name, lngLat: [longitude, latitude] });
    }
    map.getSource('stations')?.setData(stationFeatures());
  } catch {
    setTimeout(loadStations, 10000);
  }
}

function openStationAt(point) {
  if (!map.getLayer('stations')) return;
  const box = [[point.x - 6, point.y - 6], [point.x + 6, point.y + 6]];
  const [hit] = map.queryRenderedFeatures(box, { layers: ['stations'] });
  if (hit) openStation(stations.get(hit.properties.id));
}

function openStation(station) {
  openSheet({ type: 'station', id: station.id, arrivals: null }, station.name, 'Next departures');
  loadArrivals();
}

async function loadArrivals() {
  const target = sheet;
  if (target?.type !== 'station') return;
  clearTimeout(loadArrivals.timer);
  try {
    const json = await getJSON(`${BASE}/predictions?filter%5Bstop%5D=${encodeURIComponent(target.id)}`
      + '&include=trip'); // no page limit: trips ending here would fill it
    const trips = new Map((json.included || []).map((t) => [t.id, t.attributes]));
    target.arrivals = json.data
      .filter((p) => p.attributes.departure_time) // no departure means you cannot board here
      .map((p) => ({
        time: Date.parse(p.attributes.arrival_time || p.attributes.departure_time),
        routeId: p.relationships.route.data.id,
        headsign: p.attributes.trip_headsign || trips.get(p.relationships.trip?.data?.id)?.headsign || '',
        status: p.attributes.status,
      }))
      .sort((a, b) => a.time - b.time);
    target.error = null;
  } catch (err) {
    target.error = err.message;
  }
  if (sheet !== target) return; // closed or replaced while loading
  renderArrivals();
  loadArrivals.timer = setTimeout(loadArrivals, ARRIVALS_MS);
}

function countdown(time) {
  const seconds = (time - Date.now()) / 1000;
  if (seconds <= 30) return 'Now';
  if (seconds < 60) return 'Due';
  return `${Math.floor(seconds / 60)} min`;
}

function renderArrivals() {
  if (sheet?.type !== 'station') return;
  if (!sheet.arrivals) {
    if (sheet.error) fillSheet(el('p', 'muted', `Arrivals unavailable (${sheet.error}). Retrying…`));
    return;
  }
  const upcoming = sheet.arrivals.filter((a) => a.time > Date.now() - 15000).slice(0, 8);
  if (!upcoming.length) {
    fillSheet(el('p', 'muted', 'No live predictions right now.'));
    return;
  }
  fillSheet(...upcoming.map((a) => el(
    'div', 'row arrival',
    badge(a.routeId),
    el('span', 'grow', a.headsign, a.status ? el('small', 'muted', a.status) : null),
    el('strong', '', countdown(a.time)),
  )));
}

// ---- routes ----

async function focusRoute(id) {
  const route = routeInfo.get(id);
  if (!route) return;
  showType(route.type);
  openSheet({ type: 'route', id }, route.type === 3 ? `Route ${route.short_name}` : route.long_name,
    route.direction_destinations.filter(Boolean).join(' ↔ '));
  const target = sheet;
  renderRoute();
  if (route.type === 3) await loadBusLine(id);
  if (sheet !== target) return;

  const points = [...railLines, ...(busLines.get(id) || [])]
    .filter((f) => f.properties.routeId === id)
    .flatMap((f) => f.geometry.coordinates);
  if (!points.length) return;
  setCinematic(false);
  following = false;
  const bounds = points.reduce((b, p) => b.extend(p), new maplibregl.LngLatBounds());
  const narrow = innerWidth <= 600;
  map.fitBounds(bounds, {
    padding: narrow ? { top: 160, bottom: innerHeight * 0.45, left: 20, right: 20 }
      : { top: 60, bottom: 60, left: 280, right: 310 },
    pitch: 40,
    duration: 1800,
  });
}

function renderRoute() {
  if (sheet?.type !== 'route') return;
  const count = [...vehicles.values()].filter((v) => v.routeId === sheet.id).length;
  const own = alerts.filter((a) => a.routes.includes(sheet.id));
  fillSheet(
    el('p', '', `${count} ${count === 1 ? 'vehicle' : 'vehicles'} on the map now`),
    ...(own.length
      ? own.map((a) => el('div', 'alert', el('strong', '', a.effect), el('p', '', a.header)))
      : [el('p', 'muted', 'No active service alerts.')]),
  );
}

// ---- service alerts ----

const DISRUPTIONS = new Set(['SUSPENSION', 'SHUTTLE', 'DELAY', 'CANCELLATION', 'DETOUR', 'STATION_CLOSURE',
  'STOP_CLOSURE', 'STOP_MOVE', 'SERVICE_CHANGE', 'SNOW_ROUTE']);
const LINE_EFFECTS = new Set(['SUSPENSION', 'SHUTTLE', 'DELAY', 'CANCELLATION', 'STATION_CLOSURE']);

async function loadAlerts() {
  if (!document.hidden) {
    try {
      const { data } = await getJSON(`${BASE}/alerts?filter%5Bdatetime%5D=NOW`);
      alerts = data
        .filter((a) => DISRUPTIONS.has(a.attributes.effect))
        .map((a) => ({
          code: a.attributes.effect,
          effect: a.attributes.effect.replaceAll('_', ' ').toLowerCase(),
          severity: a.attributes.severity,
          header: a.attributes.header,
          routes: [...new Set(a.attributes.informed_entity.map((e) => e.route).filter(Boolean))],
          // subway and light rail first
          rank: a.attributes.informed_entity.some((e) => e.route_type <= 1) ? 1 : 0,
        }))
        .sort((a, b) => b.rank - a.rank || b.severity - a.severity);

      // Highlight a whole rail line only for disruptions that matter
      alertedRoutes = new Set(alerts
        .filter((a) => LINE_EFFECTS.has(a.code) && (a.severity >= 5 || a.code === 'SUSPENSION' || a.code === 'SHUTTLE'))
        .flatMap((a) => a.routes));
      $('alerts-button').textContent = `Alerts (${alerts.length})`;
      drawRoutes();
      if (sheet?.type === 'alerts') renderAlerts();
      renderRoute();
    } catch {
      // keep the last alerts and try again next round
    }
  }
  setTimeout(loadAlerts, alerts.length ? ALERTS_MS : 15000);
}

function renderAlerts() {
  if (!alerts.length) {
    fillSheet(el('p', 'muted', 'No active disruptions reported.'));
    return;
  }
  fillSheet(...alerts.map((a) => listButton(
    'alert',
    () => a.routes[0] && focusRoute(a.routes[0]),
    el('span', 'badges', ...a.routes.slice(0, 4).map(badge),
      a.routes.length > 4 ? el('small', 'muted', `+${a.routes.length - 4}`) : null),
    el('strong', '', a.effect),
    el('span', '', a.header),
  )));
}

// ---- near me ----

const meMarker = new maplibregl.Marker({ element: el('div', 'me') });

function nearMe() {
  openSheet({ type: 'near' }, 'Stops near you');
  const target = sheet;
  const say = (text) => sheet === target && fillSheet(el('p', 'muted', text));
  if (!navigator.geolocation) return say('This browser cannot share your location.');
  say('Finding you…');

  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    const here = [coords.longitude, coords.latitude];
    const away = metres(here, DOWNTOWN) / 1000;
    // Outside Boston, the location is not sent anywhere
    if (away > 40) return say(`Near me works around Boston. You are about ${Math.round(away)} km away.`);

    try {
      const { data } = await getJSON(`${BASE}/stops?filter%5Blatitude%5D=${here[1].toFixed(4)}`
        + `&filter%5Blongitude%5D=${here[0].toFixed(4)}&filter%5Bradius%5D=0.01&sort=distance&page%5Blimit%5D=30`);
      const found = new Map();
      for (const s of data) {
        if (s.attributes.location_type > 1) continue; // entrances and walkways
        // Platforms of one station collapse into the station
        const parent = stations.get(s.relationships.parent_station?.data?.id);
        const stop = parent || { id: s.id, name: s.attributes.name, lngLat: [s.attributes.longitude, s.attributes.latitude] };
        if (!found.has(stop.id)) found.set(stop.id, stop);
      }
      if (sheet !== target) return;
      meMarker.setLngLat(here).addTo(map);
      flyTo(here);
      if (!found.size) return say('No stops within about 1 km.');
      fillSheet(...[...found.values()].slice(0, 8).map((stop) => listButton(
        'arrival',
        () => { flyTo(stop.lngLat, 16); openStation(stop); },
        el('span', 'grow', stop.name),
        el('small', 'muted', `${Math.max(1, Math.round(metres(here, stop.lngLat) / 80))} min walk`),
      )));
    } catch (err) {
      say(`Could not load stops (${err.message}). Try again.`);
    }
  }, () => say('Location was not shared. Allow it in your browser to use this.'), { timeout: 10000 });
}

// ---- crowding ----

const CROWDING = {
  EMPTY: [1, 'Empty'],
  MANY_SEATS_AVAILABLE: [1, 'Seats available'],
  FEW_SEATS_AVAILABLE: [2, 'Few seats left'],
  STANDING_ROOM_ONLY: [3, 'Standing room only'],
  CRUSHED_STANDING_ROOM_ONLY: [3, 'Very crowded'],
  FULL: [3, 'Full'],
  NOT_ACCEPTING_PASSENGERS: [3, 'Not boarding'],
};

function renderCrowding(v) {
  // With no figure for the whole train, use its most crowded car
  const busiest = v.cars.map((c) => CROWDING[c.occupancy_status]).filter(Boolean).sort((x, y) => y[0] - x[0])[0];
  const [level, text] = CROWDING[v.occupancy] || busiest || [0, 'not reported'];
  const meter = el('span', `meter level-${level}`, el('i'), el('i'), el('i'));
  $('card-crowd').replaceChildren(...(level ? [meter, text] : [text]));

  // Some subway trains report each car separately
  const cars = v.cars.some((c) => CROWDING[c.occupancy_status]) ? v.cars : [];
  $('card-cars').replaceChildren(...cars.map((c) => {
    const [carLevel, carText] = CROWDING[c.occupancy_status] || [0, 'not reported'];
    const box = el('span', `car level-${carLevel}`);
    box.title = `Car ${c.label}: ${carText}`;
    return box;
  }));
}

// ---- search ----

let matches = [];
let active = 0;

function search(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const found = [];
  const add = (rank, text, kind, run) => found.push({ rank, text, kind, run });
  const score = (...names) => {
    const lower = names.filter(Boolean).map((n) => n.toLowerCase());
    if (lower.includes(q)) return 0;
    if (lower.some((n) => n.startsWith(q))) return 1;
    return lower.some((n) => n.includes(q)) ? 2 : -1;
  };

  for (const [id, r] of routeInfo) {
    const rank = score(r.short_name, r.long_name, routeLabel(id));
    if (rank >= 0) add(rank, r.type === 3 ? `Route ${r.short_name}` : r.long_name, TYPES[r.type], () => focusRoute(id));
  }
  for (const s of stations.values()) {
    const rank = score(s.name);
    if (rank >= 0) add(rank + 0.1, s.name, 'Station', () => { flyTo(s.lngLat); openStation(s); });
  }
  if (q.length >= 3) {
    for (const v of vehicles.values()) {
      const rank = score(v.label);
      if (rank >= 0) {
        add(rank + 0.2, `Vehicle ${v.label}`, v.name, () => {
          const now = vehicles.get(v.id);
          if (!now) return;
          showType(now.type);
          select(now.id);
          flyTo(position(now, performance.now()), 16);
        });
      }
    }
  }
  return found.sort((a, b) => a.rank - b.rank || a.text.localeCompare(b.text, undefined, { numeric: true })).slice(0, 7);
}

function renderResults() {
  const box = $('results');
  box.hidden = !$('search').value.trim();
  if (!matches.length) {
    box.replaceChildren(el('li', 'muted', 'No matches'));
    return;
  }
  box.replaceChildren(...matches.map((m, i) => el('li', '', listButton(
    i === active ? 'active' : '', () => choose(i), el('span', 'grow', m.text), el('small', 'muted', m.kind),
  ))));
}

function choose(i) {
  const match = matches[i];
  if (!match) return;
  $('search').value = '';
  $('search').blur();
  $('results').hidden = true;
  match.run();
}

// ---- wiring ----

$('search').addEventListener('input', (e) => {
  matches = search(e.target.value);
  active = 0;
  renderResults();
});
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    active = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % (matches.length || 1);
    renderResults();
  } else if (e.key === 'Enter') {
    choose(active);
  } else if (e.key === 'Escape') {
    e.stopPropagation();
    e.target.value = '';
    $('results').hidden = true;
  }
});

$('alerts-button').addEventListener('click', () => {
  openSheet({ type: 'alerts' }, 'Service alerts', 'Active disruptions. Select one to see its route.');
  renderAlerts();
});
$('near-button').addEventListener('click', nearMe);
$('sheet-close').addEventListener('click', closeSheet);

// On phones the controls start folded away so the map stays visible
function setCollapsed(collapsed) {
  document.body.classList.toggle('collapsed', collapsed);
  $('collapse').setAttribute('aria-expanded', !collapsed);
  $('collapse').textContent = collapsed ? '▸' : '▾';
}
$('collapse').addEventListener('click', () => setCollapsed(!document.body.classList.contains('collapsed')));
setCollapsed(innerWidth <= 600);

setInterval(renderArrivals, 1000);
map.once('load', () => {
  loadStations();
  loadAlerts();
});
