// Records vehicle positions for the time-lapse replay.
//   node record.js        one sample a minute
//   node record.js 30     one sample every 30 seconds
// Keeps the last 24 hours in data/history.json. Stop with Ctrl+C and start again any time.
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, 'data', 'history.json');
const every = Math.max(Number(process.argv[2]) || 60, 10) * 1000;
const DAY = 24 * 60 * 60 * 1000;

let history = { vehicles: [], frames: [] };
try {
  history = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.error(`Cannot read ${FILE}: ${err.message}. Move it aside and try again.`);
    process.exit(1);
  }
}
const index = new Map(history.vehicles.map(([id, route], i) => [`${id}|${route}`, i]));

async function sample() {
  try {
    const res = await fetch('https://api-v3.mbta.com/vehicles', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();

    // Same compact format as extras.js: [vehicle, x, y, bearing, vehicle, x, y, bearing, ...]
    const points = [];
    for (const item of data) {
      const { latitude, longitude, bearing } = item.attributes;
      if (latitude == null || longitude == null) continue;
      const route = item.relationships.route?.data?.id || '';
      const key = `${item.id}|${route}`;
      if (!index.has(key)) index.set(key, history.vehicles.push([item.id, route]) - 1);
      points.push(index.get(key), Math.round((longitude + 71) * 1e4), Math.round((latitude - 42) * 1e4), bearing || 0);
    }

    const now = Date.now();
    history.frames = history.frames.filter((f) => now - f.t < DAY);
    history.frames.push({ t: now, p: points });

    // Write a copy first so a crash never leaves half a file
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(history));
    fs.renameSync(`${FILE}.tmp`, FILE);
    console.log(`${new Date(now).toLocaleTimeString()}  ${points.length / 4} vehicles, ${history.frames.length} samples`);
  } catch (err) {
    console.error(`Skipped a sample: ${err.message}`);
  }
  setTimeout(sample, every);
}

sample();
