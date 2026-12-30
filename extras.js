// Time-lapse replay, live stats, share links and keyboard shortcuts.
// Loaded after features.js and shares the same globals.

const SESSION_FRAMES = 600; // about an hour of samples
const SPEEDS = [1, 5, 10, 30, 60, 120, 300, 900];
const GAP_MS = 5 * 60 * 1000; // never glide across a hole in the recording

const bostonClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit',
});

function toast(text) {
  const box = $('toast');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, 4000);
}

// ---- recording ----

// A "track" is { vehicles: [[id, routeId]], frames: [{ t, p }] }, as written by record.js
const session = { vehicles: [], frames: [], index: new Map() };

function recordSample() {
  const points = [];
  for (const v of vehicles.values()) {
    const key = `${v.id}|${v.routeId}`;
    if (!session.index.has(key)) session.index.set(key, session.vehicles.push([v.id, v.routeId]) - 1);
    points.push(session.index.get(key), Math.round((v.to[0] + 71) * 1e4), Math.round((v.to[1] - 42) * 1e4), Math.round(v.bearing));
  }
  session.frames.push({ t: Date.now(), p: points });
  if (session.frames.length > SESSION_FRAMES) session.frames.shift();
}

async function loadHistory() {
  try {
    const res = await fetch('data/history.json', { cache: 'no-store' });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const spanOf = (track) => (track?.frames.length > 1 ? track.frames.at(-1).t - track.frames[0].t : 0);

// ---- replay ----

function lookup(frame) {
  if (!frame.lookup) {
    frame.lookup = new Map();
    for (let i = 0; i < frame.p.length; i += 4) {
      frame.lookup.set(frame.p[i], [frame.p[i + 1] / 1e4 - 71, frame.p[i + 2] / 1e4 + 42, frame.p[i + 3]]);
    }
  }
  return frame.lookup;
}

// Advances the replay clock and returns the vehicles as they were at that moment
function replayVehicles(now) {
  const r = replay;
  const { frames } = r.track;
  const start = frames[0].t;
  const end = frames.at(-1).t;
  if (r.playing) r.t = Math.min(r.t + (now - r.last) * r.speed, end);
  r.last = now;
  if (r.t >= end) r.playing = false;

  let low = 0;
  let high = frames.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (frames[mid].t <= r.t) low = mid;
    else high = mid - 1;
  }
  const a = frames[low];
  const b = frames[low + 1];
  const k = b && b.t - a.t < GAP_MS ? (r.t - a.t) / (b.t - a.t) : 0;
  const next = b ? lookup(b) : null;
  const before = frames.slice(Math.max(0, low - 3), low + 1).filter((f) => a.t - f.t < GAP_MS).map(lookup);

  r.list = [...lookup(a)].map(([i, [lng, lat, bearing]]) => {
    const [id, routeId] = r.track.vehicles[i];
    const route = routeInfo.get(routeId);
    const to = next?.get(i);
    const here = to ? [lng + (to[0] - lng) * k, lat + (to[1] - lat) * k] : [lng, lat];
    return {
      id,
      routeId,
      bearing,
      type: route?.type ?? 3,
      color: route ? `#${route.color}` : '#9ca3af',
      from: here,
      to: here,
      start: 0,
      trail: before.map((f) => f.get(i)).filter(Boolean).map((p) => [p[0], p[1]]),
    };
  });

  $('replay-slider').value = r.t - start;
  $('replay-time').textContent = bostonClock.format(r.t);
  $('replay-play').textContent = r.playing ? '❚❚' : '▶';
  if (now - r.counted > 500) {
    r.counted = now;
    renderPanel();
  }
  return r.list;
}

async function startReplay() {
  if (replay || startReplay.busy) return;
  startReplay.busy = true;
  const saved = await loadHistory();
  startReplay.busy = false;

  // Use whichever recording covers more time
  const useSaved = spanOf(saved) > spanOf(session);
  const track = useSaved ? saved : { vehicles: session.vehicles, frames: [...session.frames] };
  if (track.frames.length < 3) return toast('Replay needs about 20 seconds of data. Try again shortly.');

  select(null);
  closeSheet();
  following = false;
  const span = spanOf(track);
  const speed = SPEEDS.find((s) => span / s <= 45000) || SPEEDS.at(-1);
  replay = { track, speed, t: track.frames[0].t, last: performance.now(), counted: 0, playing: true, list: [] };

  $('replay-slider').max = span;
  $('replay-speed').textContent = `${speed}×`;
  const minutes = Math.max(1, Math.round(span / 60000));
  $('replay-source').textContent = `${useSaved ? 'Recording' : 'Since you opened the page'}: ${minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} hours`} · Boston time`;
  $('replay').hidden = false;
  document.body.classList.add('replaying');
  if (innerWidth <= 600) setCollapsed(true);
}

function exitReplay() {
  if (!replay) return;
  replay = null;
  $('replay').hidden = true;
  document.body.classList.remove('replaying');
  renderPanel();
}

function playPause() {
  if (!replay) return;
  const { frames } = replay.track;
  if (!replay.playing && replay.t >= frames.at(-1).t) replay.t = frames[0].t;
  replay.playing = !replay.playing;
}

// ---- live stats ----

function tile(value, label) {
  return el('div', 'tile', el('strong', '', String(value)), el('small', 'muted', label));
}

function openStats() {
  exitReplay();
  openSheet({ type: 'stats' }, 'Right now', 'All vehicles in the live feed');
  renderStats();
}

function renderStats() {
  if (sheet?.type !== 'stats') return;
  const all = [...vehicles.values()];
  if (!all.length) return;

  const moving = all.filter((v) => v.state !== 'stopped at').length;
  const perRoute = new Map();
  for (const v of all) if (v.routeId) perRoute.set(v.routeId, (perRoute.get(v.routeId) || 0) + 1);
  const busiest = [...perRoute].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const top = busiest[0]?.[1] || 1;

  const levels = [0, 0, 0];
  for (const v of all) {
    const known = CROWDING[v.occupancy];
    if (known) levels[known[0] - 1] += 1;
  }
  const reported = levels[0] + levels[1] + levels[2];

  fillSheet(
    el('div', 'tiles', tile(moving, 'moving'), tile(all.length - moving, 'stopped'), tile(perRoute.size, 'routes active')),
    el('h3', '', 'Busiest routes'),
    ...busiest.map(([id, count]) => {
      const bar = el('i');
      bar.style.width = `${(count / top) * 100}%`;
      const row = listButton('stat', () => focusRoute(id), badge(id), el('span', 'track', bar), el('span', 'value', String(count)));
      row.title = `${routeLabel(id)}: ${count} vehicles`;
      return row;
    }),
    el('h3', '', 'Crowding'),
    ...(reported
      ? ['Seats available', 'Few seats left', 'Standing or full'].map((label, i) => el(
        'div', 'row arrival',
        el('span', `meter level-${i + 1}`, el('i'), el('i'), el('i')),
        el('span', 'grow', label),
        el('strong', '', `${Math.round((levels[i] / reported) * 100)}%`),
      ))
      : [el('p', 'muted', 'Not reported right now.')]),
    el('p', 'muted small', `Based on ${reported} vehicles that report crowding.`),
  );
}

// ---- share links ----

async function share() {
  const c = map.getCenter();
  const view = [c.lng.toFixed(5), c.lat.toFixed(5), map.getZoom().toFixed(2), Math.round(map.getPitch()), Math.round(map.getBearing())];
  const params = new URLSearchParams({ c: view.join(','), t: theme });
  if (selectedId) params.set('v', selectedId);
  else if (sheet?.type === 'station') params.set('s', sheet.id);
  else if (sheet?.type === 'route') params.set('r', sheet.id);
  const url = `${location.origin}${location.pathname}#${params}`;

  try {
    await navigator.clipboard.writeText(url);
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    toast(local ? 'Link copied. It works only on this computer until the site is online.' : 'Link copied.');
  } catch {
    history.replaceState(null, '', url);
    toast('Copy the link from the address bar.');
  }
}

// Reopens whatever the link pointed at, once the data it needs has arrived
async function applyShared() {
  if (applyShared.done || !vehicles.size || !routeInfo.size) return;
  applyShared.done = true;

  const id = shared.q.get('v');
  const stopId = shared.q.get('s');
  const routeId = shared.q.get('r');
  if (id) {
    const v = vehicles.get(id);
    if (!v) return toast('That vehicle is no longer in service.');
    select(id);
    flyTo(position(v, performance.now()), shared.view?.zoom || 16);
  } else if (routeId) {
    focusRoute(routeId);
  } else if (stopId) {
    if (stations.has(stopId)) return openStation(stations.get(stopId));
    try {
      const { data } = await getJSON(`${BASE}/stops/${encodeURIComponent(stopId)}`);
      openStation({ id: data.id, name: data.attributes.name, lngLat: [data.attributes.longitude, data.attributes.latitude] });
    } catch {
      toast('That stop could not be found.');
    }
  }
}

// ---- keyboard shortcuts ----

const SHORTCUTS = [
  ['/', 'Search', () => { setCinematic(false); $('search').focus(); }],
  ['t', 'Next theme', () => {
    const names = [...Object.keys(THEMES), 'auto'];
    setTheme(names[(names.indexOf(themeChoice) + 1) % names.length]);
  }],
  ['c', 'Cinematic mode', () => setCinematic(!cinematic)],
  ['r', 'Replay or back to live', () => (replay ? exitReplay() : startReplay())],
  [' ', 'Play or pause replay', playPause],
  ['s', 'Stats', openStats],
  ['a', 'Service alerts', () => $('alerts-button').click()],
  ['n', 'Stops near me', nearMe],
  ['f', 'Follow selected vehicle', () => selectedId && $('follow').click()],
  ['?', 'This list', showShortcuts],
];

function showShortcuts() {
  openSheet({ type: 'help' }, 'Keyboard shortcuts');
  fillSheet(...SHORTCUTS.map(([key, label]) => el('div', 'row arrival', el('kbd', '', key === ' ' ? 'Space' : key), el('span', 'grow', label))),
    el('div', 'row arrival', el('kbd', '', 'Esc'), el('span', 'grow', 'Close')));
}

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.target.matches('input[type="search"], input[type="text"]')) return;
  // Space on a button or checkbox already does its own job
  if (e.key === ' ' && e.target.matches('button, input')) return;
  const found = SHORTCUTS.find(([key]) => key === e.key.toLowerCase());
  if (!found || (e.key === ' ' && !replay)) return;
  e.preventDefault();
  found[2]();
});

// ---- wiring ----

$('stats-button').addEventListener('click', openStats);
$('replay-button').addEventListener('click', () => (replay ? exitReplay() : startReplay()));
$('share-button').addEventListener('click', share);
$('keys-button').addEventListener('click', showShortcuts);
$('replay-play').addEventListener('click', playPause);
$('replay-exit').addEventListener('click', exitReplay);
$('replay-slider').addEventListener('input', (e) => {
  if (replay) replay.t = replay.track.frames[0].t + Number(e.target.value);
});
$('replay-speed').addEventListener('click', () => {
  if (!replay) return;
  replay.speed = SPEEDS[(SPEEDS.indexOf(replay.speed) + 1) % SPEEDS.length];
  $('replay-speed').textContent = `${replay.speed}×`;
});
