# City Pulse

Boston's buses, trains and ferries moving live across a 3D city map.

**[Open the live demo](https://city-pulse-olive.vercel.app/)**

![City Pulse showing live vehicles on a dark 3D map of Boston](preview.jpg)

Built with plain JavaScript, [MapLibre GL](https://maplibre.org/) and the
[MBTA V3 API](https://www.mbta.com/developers/v3-api). No framework, build step or API key.

## Features

- **Live map:** 3D vehicles that face the way they are heading, with trails and route lines
- **Stations:** live departure countdowns
- **Search:** routes, stations and vehicles
- **Alerts and crowding:** disrupted rail lines highlighted, seats shown per vehicle
- **Near me:** stops within about a kilometre
- **Time-lapse:** replay what the map has seen, or a whole recorded day
- **Stats and sharing:** busiest routes, and links that reopen the same view
- **Themes:** Midnight, Neon, Daylight and Auto, plus an opening flyover and cinematic orbit
- Keyboard shortcuts (press `?`), a phone layout and reduced-motion support

## Run it

    node server.js

Then open http://localhost:5173.

## Problems I had to solve

**Positions arrive only every few seconds.** Each vehicle glides from where it is drawn
now to its newest reported position. The map runs slightly behind the feed, but nothing jumps.

**Filtered vehicles stayed on screen.** The app was sending the map new shapes faster than
it could draw them. Each update now waits for the last one, with a time limit so a moving
camera cannot stall it.

**Busy stations showed no departures.** Trips that ended at the station filled the whole
result limit. Fetching the full list and filtering it in the app fixed it.

**A day of positions is large.** The recorder stores each vehicle's name once, then only
small whole numbers for every sample.

## Time-lapse

Replay works straight away with what the page has seen since it was opened.
To replay a whole day, leave the recorder running:

    node record.js

It keeps the last 24 hours in `data/history.json`, which the app picks up by itself.

## Project layout

| File | What it does |
|------|--------------|
| `app.js` | Map, themes, vehicles, route lines and camera |
| `features.js` | Stations, search, alerts, crowding and Near me |
| `extras.js` | Replay, stats, share links and shortcuts |
| `record.js` | Records a day of positions |
| `server.js` | Small local server |

## Deploy

It is a static site, so any static host can serve it. The live demo runs on Vercel.
`server.js` is only needed on your own computer.

## Privacy

Near me sends your location to the MBTA to find stops, and only if you are near Boston.
Nothing is sent anywhere else or stored. Your theme choice is saved in your browser.

## Credits

Transit data from the MBTA. Map tiles by [OpenFreeMap](https://openfreemap.org),
data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
