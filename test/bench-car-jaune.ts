import * as fs from "node:fs";
import { loadGTFS } from "../src/gtfs/GTFSLoader";
import { RaptorAlgorithmFactory } from "../src/raptor/RaptorAlgorithmFactory";

const ZIP = process.env.GTFS_ZIP || "/tmp/car-jaune.gtfs.zip";

async function run() {
  console.time("loadGTFS");
  const [allTrips, transfers, interchange] = await loadGTFS(fs.createReadStream(ZIP));
  console.timeEnd("loadGTFS");

  // Some feeds list trip_ids in trips.txt that have no rows in stop_times.txt
  const trips = allTrips.filter(t => t.stopTimes && t.stopTimes.length > 0);
  console.log(`trips: ${trips.length} (dropped ${allTrips.length - trips.length} empty)`);
  const stopTimes = trips.reduce((n, t) => n + t.stopTimes.length, 0);
  console.log(`stop_times: ${stopTimes}`);

  const passes = 5;
  const times: number[] = [];
  for (let i = 0; i < passes; i++) {
    const t0 = process.hrtime.bigint();
    RaptorAlgorithmFactory.create(trips, transfers, interchange);
    const t1 = process.hrtime.bigint();
    times.push(Number(t1 - t0) / 1e6);
  }
  console.log(`create() ms (5 runs): ${times.map(x => x.toFixed(1)).join(", ")}`);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  console.log(`create() avg: ${avg.toFixed(1)} ms`);

  try {
    const dated = process.hrtime.bigint();
    RaptorAlgorithmFactory.create(trips, transfers, interchange, new Date());
    const dated2 = process.hrtime.bigint();
    console.log(`create(date) ms: ${(Number(dated2 - dated) / 1e6).toFixed(1)}`);
  } catch (e) {
    console.log(`create(date) skipped: ${(e as Error).message}`);
  }

  console.log(`heap: ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)} MB`);
}

run().catch(e => { console.error(e); process.exit(1); });
