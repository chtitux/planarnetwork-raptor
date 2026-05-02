# Itinerary planning between POIs

This guide explains how to plan itineraries between two arbitrary
**Points of Interest (POIs)** that are *not* GTFS stops, using
`raptor-journey-planner` without modifying the library and without
reaching into private fields.

The recipe scales to a POI database of arbitrary size (11k, 1M, …):
**only the two POIs involved in the current query are ever passed to
the planner**, so per-query cost is independent of how many POIs you
have on file.

---

## Goal

> Given a database of POIs, when a user asks "how do I get from POI A
> to POI B?", produce an itinerary that:
>
> - takes walking time from POI A to its nearby stops into account,
> - uses GTFS transit between stops,
> - takes walking time from a nearby stop to POI B into account,
> - is optimal (the planner *itself* picks which nearby stop to use,
>   walk times included).

A POI is anything with a position: a museum, a shop, an address the
user typed, a pin on a map. POIs are not in `stops.txt` and we don't
want to add them there.

---

## Why the obvious approaches don't work for this scale

| approach | problem |
|---|---|
| Add all POIs to `transfers` once and call `create()` once | The factory only registers stops that appear on a route path into the algorithm's stop universe. POIs on no route get silently dropped — the algorithm can't write arrivals to them. |
| Bake all POIs as phantom trips once at startup | Per-query cost grows with the POI count (the `ScanResultsFactory` pre-allocates over the entire universe every query). 11k POIs ≈ doubles query latency, 1M POIs is unusable. |
| Inject 2 POIs and rebuild per query, then reach into `(raptor as any).routeStopIndex` to skip the rebuild | Works in 24 ms but relies on TypeScript-private fields — fragile across library versions. |

The chosen recipe sidesteps all three.

---

## The recipe — phantom trips, per query

For each query:

1. Append **two phantom trips** to a clone of the GTFS trips array — one
   per POI in the query. The phantom trip has a single stop time (the
   POI itself) with `pickUp: false` and `dropOff: false`.
2. Add the POIs' walking edges to a clone of the `transfers` map.
3. Call `RaptorAlgorithmFactory.create(...)` with these per-query
   inputs.
4. Run a query (`DepartAfterQuery`, `RangeQuery`,
   `GroupStationDepartAfterQuery`) using the POI ids as origin and
   destination.

The phantom trip's only purpose is to make the factory register the
POI as a known stop in the algorithm's universe. `pickUp: false`
ensures the algorithm never tries to board a route from the phantom
stop — it's a transfer-only node.

---

## Why this is correct

After `create()` runs:

- The POI is in `usefulTransfers` because the phantom trip's path
  visits it (`src/raptor/RaptorAlgorithmFactory.ts:63`).
- The POI is therefore in `Object.keys(usefulTransfers)`, which is the
  stop universe `ScanResultsFactory` allocates over
  (`src/raptor/RaptorAlgorithmFactory.ts:81`).
- `bestArrivals[POI]`, `kArrivals[0][POI]`, `kConnections[POI]` are
  all pre-allocated — `setTransfer(transfer, time)` writes to the POI
  succeed and `bestArrival(POI)` returns a real number.
- `routesAtStop[POI]` does **not** include the phantom route because
  `pickUp: false` disables the `routesAtStop[stop].push(routeId)` line
  (`src/raptor/RaptorAlgorithmFactory.ts:67`). So the algorithm never
  tries to board the phantom route.
- The phantom route exists in `tripsByRoute` and `routePath`, but it's
  a dead branch — no real query path traverses it, no journey returned
  to the user contains it.

The walk-aware optimality is real: when the algorithm reaches a real
stop near POI B, it iterates `transfers[real_stop]`, which now
includes the walking edge to POI B with the actual walk duration.
Different "nearby stop" candidates compete on (transit + walk) total
time, and the planner picks the best.

---

## Suggested architecture

For a browser app:

```
┌────────────── main thread ──────────────┐    ┌─────────── Web Worker ───────────┐
│  UI (loading screen, search form,       │    │  GTFS in memory:                 │
│  results list)                          │    │    baseTrips / baseTransfers     │
│                                         │    │    baseInterchange / stops       │
│  POI database + spatial index           │    │                                  │
│  (your code, 1M POIs, kd-tree etc)      │ ←→ │  planForPois(poiA, poiB, …)      │
│                                         │    │                                  │
└─────────────────────────────────────────┘    └──────────────────────────────────┘
        ↑                                                       ↑
        │            postMessage round-trips                    │
        │                                                       │
        └─────────── IndexedDB cache (sql.js binary) ───────────┘
```

- **Main thread** holds the POI database, the search UI, and a kd-tree
  (or geohash bucket) for "nearest GTFS stops to a lat/lng".
- **Worker** holds the loaded GTFS arrays and exposes `planForPois`.
- **IndexedDB** caches the parsed SQLite binary so return visits skip
  the 4-second download+parse.

Per query, the main thread sends `{poiA, poiB, date, time}` to the
worker, the worker rebuilds the planner with the 2 POIs injected,
runs the scan, hydrates, and posts the journeys back.

---

## Implementation

### 1. Worker boot (once)

```ts
import { loadGTFS } from "raptor-journey-planner";
import * as fs from "node:fs"; // or browser equivalent / gtfs-sqljs

let baseTrips, baseTransfers, baseInterchange, stops;

async function init(zipUrl: string) {
  postProgress("downloading");
  const stream = await fetchAsStream(zipUrl);

  postProgress("parsing");
  [baseTrips, baseTransfers, baseInterchange, stops] = await loadGTFS(stream);

  postProgress("ready");
}
```

If you use `gtfs-sqljs` + `gtfs-sqljs-raptor`, replace `loadGTFS` with
`buildRaptorInputs(gtfs, options)` — same outputs.

### 2. Helpers

```ts
import { Service, type Trip, type Transfer } from "raptor-journey-planner";

const ALWAYS_ON = new Service(
  0, 99999999,
  { 0: true, 1: true, 2: true, 3: true, 4: true, 5: true, 6: true },
  {},
);

function phantomTripFor(stopId: string): Trip {
  return {
    tripId: `__poi_${stopId}`,
    serviceId: "__always",
    service: ALWAYS_ON,
    stopTimes: [{
      stop: stopId,
      arrivalTime: 0,
      departureTime: 0,
      pickUp: false,   // never queueable as a boarding point
      dropOff: false,  // and never alightable
    }],
  };
}

function walkEdge(origin: string, destination: string, duration: number): Transfer {
  return {
    origin,
    destination,
    duration,
    startTime: 0,
    endTime: Number.MAX_SAFE_INTEGER,
  };
}
```

### 3. Per-query plan

```ts
import {
  RaptorAlgorithmFactory,
  JourneyFactory,
  DepartAfterQuery,
  type Journey,
} from "raptor-journey-planner";

interface Poi { id: string; lat: number; lon: number; }

function planForPois(
  poiA: Poi,
  poiB: Poi,
  date: Date,
  timeSecondsSinceMidnight: number,
): Journey[] {
  const aNearby = nearestStops(poiA, stops, /*radiusMeters*/ 400);
  const bNearby = nearestStops(poiB, stops, /*radiusMeters*/ 400);

  // 1. trips: base + 2 phantom trips
  const trips = baseTrips.concat(
    phantomTripFor(poiA.id),
    phantomTripFor(poiB.id),
  );

  // 2. transfers: shallow clone, then add edges for the 2 POIs
  const transfers = { ...baseTransfers };

  // POI A as origin: outbound walks to nearby real stops
  transfers[poiA.id] = aNearby.map(s =>
    walkEdge(poiA.id, s.id, walkSeconds(poiA, s)),
  );

  // POI B as destination: each nearby real stop gets ONE extra edge to POI B.
  // Override only those few stops; everyone else inherits via the spread.
  for (const s of bNearby) {
    transfers[s.id] = (baseTransfers[s.id] || []).concat(
      walkEdge(s.id, poiB.id, walkSeconds(s, poiB)),
    );
  }

  // 3. interchange: shallow clone, set 0 for the 2 POIs
  const interchange = { ...baseInterchange, [poiA.id]: 0, [poiB.id]: 0 };

  // 4. Build a fresh planner — POIs are now first-class stops
  const raptor = RaptorAlgorithmFactory.create(trips, transfers, interchange);

  // 5. Plan
  return new DepartAfterQuery(raptor, new JourneyFactory()).plan(
    poiA.id, poiB.id, date, timeSecondsSinceMidnight,
  );
}
```

`nearestStops` and `walkSeconds` are application-level — typically a
kd-tree or geohash lookup over `stops[].latitude/longitude` + haversine
× walking-speed. Keep them on the worker side (you don't want to ship
1M POI lat/lngs to the worker on every query — but the *stops* index is
small and lives in the worker permanently).

### 4. Worker message protocol

```ts
self.onmessage = async (e) => {
  const msg = e.data;

  if (msg.type === "init") {
    await init(msg.zipUrl);
  }

  if (msg.type === "plan") {
    const journeys = planForPois(
      msg.poiA, msg.poiB,
      new Date(msg.dateIso),
      msg.timeSeconds,
    );
    self.postMessage({ type: "result", id: msg.id, journeys });
  }
};

function postProgress(stage: "downloading" | "parsing" | "ready") {
  self.postMessage({ type: "progress", stage });
}
```

The main thread shows a loading screen until it receives
`{type: "ready"}`, then enables the search form. Each `plan` request
gets a unique `id` so concurrent queries can be distinguished.

---

## Performance expectations

Measured on a Car-Jaune-sized feed (~2k trips, ~33k stop_times) in a
browser:

| stage | when | duration |
|---|---|---|
| Download zip + parse to SQLite | first visit only | ~4.4 s |
| Read inputs (`buildRaptorInputs` / `loadGTFS`) | every cold start | ~1.3 s |
| **Total cold start** | first visit | **~5.7 s** |
| Read cached SQLite from IndexedDB | return visit | ~150–300 ms |
| Read inputs on warm SQLite | return visit | ~1.0–1.3 s |
| **Total warm start** | return visit | **~1.3–1.6 s** |
| Per-query trips/transfers clone + phantoms | per query | ~1–2 ms |
| `RaptorAlgorithmFactory.create` | per query | ~44 ms |
| `query.plan` (Raptor scan) | per query | ~22 ms |
| Hydrate journeys | per query | ~2 ms |
| postMessage main↔worker | per query | <1 ms |
| **Total per query** | per query | **~70 ms** |

70 ms is well below the perceptual "instant response" threshold (~100
ms). The number is **independent of POI database size** — the worker
never sees the 1M POIs, only the 2 chosen for the current query.

---

## Tradeoffs

**Pros**
- Public API only — no private-field access.
- Walk-aware optimality: the planner picks the best nearby stop using
  real walk durations.
- Per-query cost depends only on feed size + 2, not on POI count.
- Works with any of the existing query classes (`DepartAfterQuery`,
  `RangeQuery`, `GroupStationDepartAfterQuery`).

**Cons**
- Per query you pay the full 44 ms `create()` cost. If your feed is
  significantly bigger than Car Jaune (e.g. Astuce: ~22k trips, ~595k
  stop_times) `create()` is ~90 ms instead of 44 ms, pushing per-query
  to ~115 ms. Still under 200 ms.
- The phantom trip and its dead route stay in `tripsByRoute` /
  `routePath` after `create()` — small memory overhead, no correctness
  impact.

**If you need to drop further**
- Strategy A: nearest-stops + manual walk legs. Skip phantom trips
  entirely; call `GroupStationDepartAfterQuery.plan(originStops,
  destStops, ...)` and stitch walking legs onto the returned journeys
  in user code. Per query ~25 ms, but the planner doesn't know walk
  times when picking which nearby stop to use, so for radii > ~300 m
  you can lose a bit of optimality.

---

## Pitfalls

- **`Date` is mutated by `GroupStationDepartAfterQuery.getJourneys`**
  when extending searches across days. Pass a fresh `Date` per query.
- **`interchange` is mutated by `create()`** (it default-fills entries
  to 0). The shallow clone (`{ ...baseInterchange }`) keeps the base
  pristine — don't drop the clone.
- **`trips.sort()` mutates the trips array order in place**. Cloning
  via `concat` produces a new array, so the base is untouched.
- **Phantom trips need a real `Service` instance**, not a plain
  object. Use the exported `Service` class with an always-on calendar
  as shown above.
- **Walking edges have time-of-day windows, not durations alone.** Use
  `startTime: 0, endTime: Number.MAX_SAFE_INTEGER` so the walk is
  always available; `duration` is the actual walking time in seconds.

---

## Summary

Per query: clone `{trips, transfers, interchange}`, append 2 phantom
trips and a handful of walking edges, call
`RaptorAlgorithmFactory.create`, run the query, post the journeys
back. ~70 ms per query, public API only, scales to a 1M-POI database
without any change in cost.
