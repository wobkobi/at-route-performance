// src/lib/feed/vehicles.ts
// Live vehicle positions from AT's GTFS-RT vehicle-locations feed, taken from the
// last poll where possible (lib/store/live-share.ts) so readers cost no AT calls.
// Each is joined to its trip's current schedule deviation from the trip-updates
// feed, yielding delay-aware LiveVehicle markers for the map.

import { INGEST_INTERVAL_SEC } from "@/lib/data/revalidate";
import { prisma } from "@/lib/db";
import { type AtTripUpdates, fetchATTripUpdates, type TripUpdate } from "@/lib/feed/at";
import { askOnce, atFetch } from "@/lib/feed/at-calls";
import { plausibleDelay } from "@/lib/feed/delay-sanity";
import { feedEpochSec } from "@/lib/feed/freshness";
import { currentPositions, newestSeenAt } from "@/lib/map/live-staleness";
import { memCache, unstable_cache } from "@/lib/mem-cache";
import type { VehicleReading } from "@/lib/off-route";
import { readSharedVehicles } from "@/lib/store/live-share";
import { parseBearing } from "@/lib/vehicle/status";
import { trainCars, type TrainUnit } from "@/lib/vehicle/train-consist";

/** A live vehicle position with its current schedule deviation (if known). */
export interface LiveVehicle {
  vehicleId: string;
  label: string | null;
  routeId: string;
  tripId: string | null;
  lat: number;
  lon: number;
  /** Signed deviation in seconds (negative early, positive late), or null. */
  delaySec: number | null;
  /** Compass heading in degrees (0 = north), or null when the feed names none. */
  bearing: number | null;
  /** GTFS trip direction (0/1), when the feed reports it. */
  directionId: number | null;
  /** Carriages (3, 6 or 9) for a train, null for anything else. */
  cars: number | null;
  /** Number plate; the feed sends one for buses only. */
  plate: string | null;
  /** GTFS-RT occupancy status (0 empty to 6 not taking passengers), when sent. */
  occupancy: number | null;
  /** Speed in km/h, when sent. */
  speedKmh: number | null;
  /** Odometer in km; trains only. */
  odometerKm: number | null;
  /** When the position was taken, epoch seconds. */
  seenAt: number | null;
}

/** Raw vehicle-locations entity shape (subset of AT's GTFS-RT JSON). */
interface VehicleEntity {
  vehicle?: {
    trip?: { trip_id?: string; route_id?: string; direction_id?: number | string };
    position?: {
      latitude?: number;
      longitude?: number;
      bearing?: number | string;
      /** Km/h from buses, metres per second from trains and ferries. */
      speed?: number | string;
      /** Metres. */
      odometer?: number | string;
    };
    vehicle?: { id?: string; label?: string; license_plate?: string };
    /** Position timestamp, epoch seconds (a number or numeric string). */
    timestamp?: number | string;
    occupancy_status?: number | string;
  };
}

/**
 * A fleet label as AT sends it, which pads train labels to a fixed width
 * ("AMP        1020").
 * @param raw - The raw label.
 * @returns The label with its runs of spaces collapsed, or null when blank.
 */
function cleanLabel(raw: string | undefined): string | null {
  return raw?.replace(/\s+/g, " ").trim() || null;
}

const DEFAULT_VEHICLES_URL = "https://api.at.govt.nz/realtime/legacy/vehiclelocations";

/**
 * Representative current delay for a trip: the deviation at its next known stop,
 * falling back to the trip-level delay. A delay too early to be real (see
 * {@link plausibleDelay}) reads as none, so the dot shows no reading rather
 * than an hour early.
 * @param tu - A trip update from the GTFS-RT feed.
 * @returns Signed seconds, or null when the feed carries no believable delay.
 */
function tripDelay(tu: TripUpdate): number | null {
  const stus = Array.isArray(tu.stop_time_update)
    ? tu.stop_time_update
    : tu.stop_time_update
      ? [tu.stop_time_update]
      : [];
  for (const stu of stus) {
    const d = stu.arrival?.delay ?? stu.departure?.delay;
    if (typeof d === "number") return plausibleDelay(d);
  }
  return typeof tu.delay === "number" ? plausibleDelay(tu.delay) : null;
}

/**
 * How far back a trip's recorded last-stop arrival counts as this run's. A trip
 * id repeats every day, so the window has to stop well short of yesterday's run
 * of the same trip, while still catching a bus still tagged with a trip it
 * finished hours ago.
 */
const ENDED_LOOKBACK_MS = 6 * 3600 * 1000;

/**
 * The vehicles in the feed whose trip is already over. AT's feed keeps a bus
 * tagged with its last trip while it lays over or heads back to the depot, so
 * about a fifth of the vehicles it lists are on a finished trip. A vehicle counts
 * as finished only when it made its trip's last-stop arrival itself, since AT can
 * hand a finished trip's id to a second vehicle running a later service.
 * Best-effort: a failed lookup ends none, leaving the feed as AT sent it.
 * @param vehicles - The feed's vehicles.
 * @returns The ids of the vehicles whose trip is over.
 */
async function finishedVehicles(vehicles: LiveVehicle[]): Promise<Set<string>> {
  const tripIds = [...new Set(vehicles.flatMap((v) => (v.tripId ? [v.tripId] : [])))];
  if (tripIds.length === 0) return new Set();
  try {
    const rows = await prisma.arrivalEvent.findMany({
      where: {
        scheduledAt: { gte: new Date(Date.now() - ENDED_LOOKBACK_MS) },
        tripId: { in: tripIds },
        lastStop: true,
      },
      select: { tripId: true, vehicleId: true },
    });
    // Trip id > the vehicles that made its last-stop arrival.
    const arrivedBy = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!r.vehicleId) continue;
      const set = arrivedBy.get(r.tripId) ?? new Set<string>();
      set.add(r.vehicleId);
      arrivedBy.set(r.tripId, set);
    }
    return new Set(
      vehicles
        .filter((v) => v.tripId !== null && arrivedBy.get(v.tripId)?.has(v.vehicleId) === true)
        .map((v) => v.vehicleId),
    );
  } catch (err) {
    console.warn(
      "[VEHICLES] Finished-trip lookup failed",
      err instanceof Error ? err.message : err,
    );
    return new Set();
  }
}

/**
 * Read both live feeds from AT, for when no recent poll has left its own read
 * behind ({@link readSharedVehicles}).
 * @returns Every live vehicle with a position.
 */
async function askForLiveVehicles(): Promise<LiveVehicle[]> {
  const [vehRes, tripUpdates] = await Promise.all([
    atFetch(process.env.AT_VEHICLELOCATIONS_URL ?? DEFAULT_VEHICLES_URL, "live"),
    fetchATTripUpdates("live", 0).catch(() => ({ entity: [] })),
  ]);

  if (!vehRes.ok) throw new Error(`AT vehicle locations ${vehRes.status}`);
  return toLiveVehicles((await vehRes.json()) as RawVehicleFeed, tripUpdates);
}

/**
 * Join each vehicle in the vehicle-locations feed to its trip's current delay.
 * @param raw - The vehicle feed's JSON.
 * @param tripUpdates - The trip updates read alongside it.
 * @returns Every vehicle with a route and a position, its trip over or not.
 */
export function toLiveVehicles(raw: RawVehicleFeed, tripUpdates: AtTripUpdates): LiveVehicle[] {
  const root = raw.response ?? raw;
  const entities = root.entity ?? [];

  // trip_id > current delay, from the trip-updates feed.
  const delayByTrip = new Map<string, number>();
  for (const e of tripUpdates.entity) {
    const tu = e.trip_update;
    if (!tu?.trip?.trip_id) continue;
    const d = tripDelay(tu);
    if (d !== null) delayByTrip.set(tu.trip.trip_id, d);
  }

  const cars = consistCars(entities);
  const out: LiveVehicle[] = [];
  for (const e of entities) {
    const v = e.vehicle;
    const lat = v?.position?.latitude;
    const lon = v?.position?.longitude;
    const routeId = v?.trip?.route_id;
    const vehicleId = v?.vehicle?.id;
    if (!routeId || vehicleId == null || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const tripId = v?.trip?.trip_id ?? null;
    // Direction arrives as a number or a numeric string depending on the feed;
    // coerce and keep only finite values. The bearing has its own reading.
    const dirNum = Number(v?.trip?.direction_id);
    const odometer = feedNumber(v?.position?.odometer);
    out.push({
      vehicleId,
      label: cleanLabel(v?.vehicle?.label),
      routeId,
      tripId,
      lat: lat as number,
      lon: lon as number,
      delaySec: tripId ? (delayByTrip.get(tripId) ?? null) : null,
      bearing: parseBearing(v?.position?.bearing),
      directionId: Number.isFinite(dirNum) ? dirNum : null,
      cars: cars.get(vehicleId) ?? null,
      plate: v?.vehicle?.license_plate?.trim() || null,
      occupancy: feedNumber(v?.occupancy_status),
      speedKmh: speedKmh(v?.position?.speed, vehicleId, v?.vehicle?.label),
      odometerKm: odometer != null && odometer > 0 ? Math.round(odometer / 1000) : null,
      seenAt: feedEpochSec(v?.timestamp),
    });
  }
  return out;
}

/** AT's electric train units carry fleet labels starting "AM" (the AM class). */
const TRAIN_LABEL = /^AM/;

/** Ferries carry their nine-digit ship radio number (MMSI) as the vehicle id. */
const FERRY_ID = /^\d{9}$/;

/**
 * A vehicle's speed in km/h. The GTFS-RT spec asks for metres per second, which
 * AT's trains and ferries send, but its buses send km/h: scaled like the rest,
 * buses on the Northern Busway read 277 km/h. A number plate does not mark a
 * bus, since ferries have one in the feed and some buses do not.
 * @param raw - The feed's speed field.
 * @param vehicleId - The feed's vehicle id.
 * @param label - The fleet label, if sent.
 * @returns Whole km/h, or null when the feed sends no speed.
 */
function speedKmh(raw: unknown, vehicleId: string, label: string | undefined): number | null {
  const speed = feedNumber(raw);
  if (speed == null) return null;
  const metresPerSec = TRAIN_LABEL.test(label ?? "") || FERRY_ID.test(vehicleId);
  return Math.round(metresPerSec ? speed * 3.6 : speed);
}

/**
 * A number from the feed, which sends some fields as numeric strings.
 * @param raw - The raw field.
 * @returns The finite number, or null.
 */
function feedNumber(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Carriages per train in service, keyed by the vehicle id of the unit carrying
 * the trip. See {@link trainCars} for how coupled units are matched.
 * @param entities - Every entity in one read of the vehicle feed.
 * @returns Vehicle id > carriages, for trains only.
 */
function consistCars(entities: VehicleEntity[]): Map<string, number> {
  const leads: TrainUnit[] = [];
  const free: TrainUnit[] = [];
  for (const e of entities) {
    const v = e.vehicle;
    const id = v?.vehicle?.id;
    const lat = v?.position?.latitude;
    const lon = v?.position?.longitude;
    if (id == null || !TRAIN_LABEL.test(v?.vehicle?.label ?? "")) continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const unit: TrainUnit = {
      id,
      lat: lat as number,
      lon: lon as number,
      speed: feedNumber(v?.position?.speed),
      bearing: parseBearing(v?.position?.bearing),
      timestamp: feedNumber(v?.timestamp),
    };
    (v?.trip?.trip_id ? leads : free).push(unit);
  }
  return trainCars(leads, free);
}

/** What the realtime ingest takes from one read of the vehicle-locations feed. */
export interface VehicleSnapshot {
  /** `trip_id` > vehicle label (fleet label preferred, else feed id) for every vehicle on a trip. */
  byTrip: Map<string, string>;
  /** `trip_id` > carriages, for every train in service. */
  carsByTrip: Map<string, number>;
  /** Every vehicle on a trip with a position, for the off-route check. */
  readings: VehicleReading[];
  /** Every vehicle the feed names, on a trip or not, for the fleet register. */
  fleet: FleetEntry[];
  /** The feed's `header.timestamp`, epoch seconds, or null when it sent none. */
  headerAt: number | null;
  /** The newest position `timestamp` across every vehicle, epoch seconds, or null. */
  newestAt: number | null;
}

/** One vehicle's descriptor from the feed, as the fleet register stores it. */
export interface FleetEntry {
  id: string;
  label: string | null;
  plate: string | null;
}

/**
 * What a poll uses when the vehicle feed could not be read: no vehicle is
 * named, so rows go in without one.
 * @returns A snapshot holding nothing.
 */
export function emptyVehicleSnapshot(): VehicleSnapshot {
  return {
    byTrip: new Map(),
    carsByTrip: new Map(),
    readings: [],
    fleet: [],
    headerAt: null,
    newestAt: null,
  };
}

/**
 * Read the vehicle-locations feed once for the realtime ingest. Uncached: the
 * ingest wants the snapshot at its own moment.
 * @returns The feed's JSON, for {@link toVehicleSnapshot} and {@link toLiveVehicles}.
 */
export async function fetchVehicleFeed(): Promise<RawVehicleFeed> {
  const res = await atFetch(process.env.AT_VEHICLELOCATIONS_URL ?? DEFAULT_VEHICLES_URL, "poll");
  if (!res.ok) throw new Error(`AT vehicle locations ${res.status}`);
  return (await res.json()) as RawVehicleFeed;
}

/** The vehicle-locations JSON, with or without AT's legacy `response` envelope. */
export interface RawVehicleFeed {
  response?: { header?: { timestamp?: number | string }; entity?: VehicleEntity[] };
  header?: { timestamp?: number | string };
  entity?: VehicleEntity[];
}

/**
 * Read the vehicle-locations JSON as the ingest uses it. The trip map tags
 * arrival rows with the vehicle, since the tripupdates feed carries none, and
 * the readings feed the off-route check (see lib/off-route.ts).
 * @param raw - The feed's JSON.
 * @returns The trip map, the positioned readings and the feed's own stamps.
 */
export function toVehicleSnapshot(raw: RawVehicleFeed): VehicleSnapshot {
  const root = raw.response ?? raw;
  const entities = root.entity ?? [];
  const headerAt = feedEpochSec(root.header?.timestamp);
  let newestAt: number | null = null;
  const byTrip = new Map<string, string>();
  const carsByTrip = new Map<string, number>();
  const cars = consistCars(entities);
  const readings: VehicleReading[] = [];
  const fleet: FleetEntry[] = [];
  for (const e of entities) {
    const v = e.vehicle;
    // Every vehicle counts towards the newest stamp, on a trip or not, so an
    // idle fleet still shows whether the feed itself is moving.
    const seenAt = feedEpochSec(v?.timestamp);
    if (seenAt != null && (newestAt == null || seenAt > newestAt)) newestAt = seenAt;
    const id = v?.vehicle?.id;
    if (id) {
      fleet.push({
        id,
        label: cleanLabel(v?.vehicle?.label),
        plate: v?.vehicle?.license_plate?.trim() || null,
      });
    }
    const tripId = v?.trip?.trip_id;
    const vid = v?.vehicle?.label ?? v?.vehicle?.id;
    if (!tripId || !vid) continue;
    byTrip.set(tripId, vid);
    const n = v?.vehicle?.id != null ? cars.get(v.vehicle.id) : undefined;
    if (n != null) carsByTrip.set(tripId, n);
    const lat = v?.position?.latitude;
    const lon = v?.position?.longitude;
    const timestamp = Number(v?.timestamp);
    const routeId = v?.trip?.route_id;
    if (routeId && Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(timestamp)) {
      readings.push({
        tripId,
        routeId,
        vehicleId: vid,
        lat: lat as number,
        lon: lon as number,
        timestamp,
      });
    }
  }
  return { byTrip, carsByTrip, readings, fleet, headerAt, newestAt };
}

/** The live vehicle list with the time it was fetched, as the Data Cache holds it. */
interface LiveEntry {
  /** When the feed was read, epoch milliseconds. */
  at: number;
  /** Every live vehicle with a position, before the age filter. */
  list: LiveVehicle[];
}

/** What {@link getLiveFeed} returns. */
export interface LiveFeed {
  /** The vehicles whose position is recent enough to show. */
  vehicles: LiveVehicle[];
  /** The newest position the feed carried, epoch seconds, or null when none was timestamped. */
  newestAt: number | null;
}

/**
 * How old a cached entry may be before a read goes to the feed itself: one
 * and a half cache windows, so an entry is never caught in the moment its own
 * refresh is due.
 */
const STALE_ENTRY_MS = INGEST_INTERVAL_SEC * 1500;

/** How long a failed read of AT's feeds for the map stands before AT is asked again. */
const LIVE_FAILURE_HOLD_MS = 5 * 60_000;

/**
 * The live vehicles and when they were read: the last poll's when it is recent,
 * AT's feeds otherwise. Vehicles whose trip is already over are left out
 * ({@link finishedVehicles}).
 * @returns The entry.
 */
async function fetchLiveEntry(): Promise<LiveEntry> {
  const { at, list } = (await readSharedVehicles()) ?? {
    at: Date.now(),
    list: await askOnce("live", LIVE_FAILURE_HOLD_MS, askForLiveVehicles),
  };
  const finished = await finishedVehicles(list);
  return { at, list: list.filter((v) => !finished.has(v.vehicleId)) };
}

/**
 * Cached snapshot of all live vehicles (120s TTL), shared across viewers. Filter by route at the call site. The age filter
 * ({@link currentPositions}) runs after the cache answers, not inside {@link fetchLiveEntry}, because
 * the file-backed Data Cache outlives restarts and would otherwise pin the map to old positions. Once the
 * entry's fetch time is past {@link STALE_ENTRY_MS}, the feed is read directly and held 60s in process,
 * so stale-while-revalidate cannot make the CDN hold an empty answer.
 * @returns The vehicles whose position is recent, and the newest position
 *   before that filter (epoch seconds, or null), so a reader can say how far
 *   behind the feed is even when every position has aged off.
 */
export async function getLiveFeed(): Promise<LiveFeed> {
  let entry = await unstable_cache(fetchLiveEntry, ["live-vehicles-v5"], {
    revalidate: INGEST_INTERVAL_SEC,
  })();
  if (Date.now() - entry.at > STALE_ENTRY_MS) {
    entry = await memCache("live-vehicles-direct", 60, fetchLiveEntry).catch(() => entry);
  }
  return { vehicles: currentPositions(entry.list, Date.now()), newestAt: newestSeenAt(entry.list) };
}

/**
 * {@link getLiveFeed}'s vehicles alone, for the callers that need only them.
 * @returns Live vehicles across the network whose position is recent.
 */
export async function getLiveVehicles(): Promise<LiveVehicle[]> {
  return (await getLiveFeed()).vehicles;
}

/**
 * Live vehicles by feed id. A failed feed read gives an empty map, so a page
 * shows nothing live rather than an error.
 * @returns Vehicle id > live vehicle.
 */
export async function getLiveVehicleMap(): Promise<Map<string, LiveVehicle>> {
  const list = await getLiveVehicles().catch(() => []);
  return new Map(list.map((v) => [v.vehicleId, v]));
}
