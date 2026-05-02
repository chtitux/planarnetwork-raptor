import type { DayOfWeek, Trip } from "../gtfs/GTFS";
import { type Interchange, RaptorAlgorithm, type TransfersByOrigin } from "./RaptorAlgorithm";
import { QueueFactory } from "./QueueFactory";
import { RouteScannerFactory } from "./RouteScanner";
import { getDateNumber } from "../query/DateUtil";
import { ScanResultsFactory } from "./ScanResultsFactory";

/**
 * Prepares GTFS data for the raptor algorithm
 */
export class RaptorAlgorithmFactory {
  private static readonly DEFAULT_INTERCHANGE_TIME = 0;
  private static readonly OVERTAKING_ROUTE_SUFFIX = "overtakes";

  /**
   * Set up indexes that are required by the Raptor algorithm. If a date is provided all trips will be pre-filtered
   * before being given to the Raptor class.
   *
   * If a date is passed all trips will be filtered to ensure they run on that date. This improves query performance
   * but reduces flexibility
   */
  public static create(
    trips: Trip[],
    transfers: TransfersByOrigin,
    interchange: Interchange,
    date?: Date
  ): RaptorAlgorithm {

    const routesAtStop = {};
    const tripsByRoute = {};
    const routeStopIndex = {};
    const routePath = {};
    const usefulTransfers = {};
    // Tracks the maximum last-stop arrival time we've seen on each route so far.
    // Lets getRouteId detect overtaking in O(1) instead of scanning the route's bucket.
    const lastArrivalByRoute: Record<string, number> = {};

    if (date) {
      const dateNumber = getDateNumber(date);
      const dow = date.getDay() as DayOfWeek;

      trips = trips.filter(trip => trip.service.runsOn(dateNumber, dow));
    }

    trips.sort((a, b) => a.stopTimes[0].departureTime - b.stopTimes[0].departureTime);

    for (const trip of trips) {
      const stopTimes = trip.stopTimes;
      const routeId = RaptorAlgorithmFactory.getRouteId(trip, lastArrivalByRoute);

      if (!routeStopIndex[routeId]) {
        const n = stopTimes.length;
        const path = new Array(n);
        const stopIndex = {};
        tripsByRoute[routeId] = [];
        routeStopIndex[routeId] = stopIndex;
        routePath[routeId] = path;

        for (let i = n - 1; i >= 0; i--) {
          const stop = stopTimes[i].stop;
          path[i] = stop;
          stopIndex[stop] = i;
          usefulTransfers[stop] = transfers[stop] || [];
          interchange[stop] = interchange[stop] || RaptorAlgorithmFactory.DEFAULT_INTERCHANGE_TIME;
          routesAtStop[stop] = routesAtStop[stop] || [];

          if (stopTimes[i].pickUp) {
            routesAtStop[stop].push(routeId);
          }
        }
      }

      tripsByRoute[routeId].push(trip);
    }

    return new RaptorAlgorithm(
      routeStopIndex,
      routePath,
      usefulTransfers,
      interchange,
      new ScanResultsFactory(Object.keys(usefulTransfers)),
      new QueueFactory(routesAtStop, routeStopIndex),
      new RouteScannerFactory(tripsByRoute),
    );
  }

  private static getRouteId(trip: Trip, lastArrivalByRoute: Record<string, number>) {
    const stopTimes = trip.stopTimes;
    const n = stopTimes.length;
    const parts = new Array<string>(n);
    for (let i = 0; i < n; i++) {
      const s = stopTimes[i];
      parts[i] = s.stop + (s.pickUp ? "1" : "0") + (s.dropOff ? "1" : "0");
    }
    let routeId = parts.join();

    const arrivalTimeA = stopTimes[n - 1].arrivalTime;
    const lastArrival = lastArrivalByRoute[routeId];

    if (lastArrival !== undefined && arrivalTimeA < lastArrival) {
      routeId += RaptorAlgorithmFactory.OVERTAKING_ROUTE_SUFFIX;
    }

    const previous = lastArrivalByRoute[routeId];
    if (previous === undefined || arrivalTimeA > previous) {
      lastArrivalByRoute[routeId] = arrivalTimeA;
    }

    return routeId;
  }
}
