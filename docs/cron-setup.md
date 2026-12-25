# Scheduled ingest

The ingest endpoints are triggered by the `scheduler` service in `docker/collector.yaml`, which runs
`scripts/scheduler.ts` from the same image as the site. `docker/collector.yaml` is its own TrueNAS
app, separate from the website's `docker/compose.yaml`, so stopping, updating or crashing the
website never stops collection. Scheduled traffic never leaves the host:

- Every ingest job goes to the `collector` service in the same app (`APP_URL`, default
  `http://collector:3000`), a copy of the app with no published port. The nightly jobs' memory peaks
  stay out of the site.
- The cache warm (`/api/warm`) goes to the website through its host port on the NAS (`WARM_URL`,
  `http://10.0.0.53:3010`), because it fills the cache of whichever server answers it.

Both apps run the same image, and each pulls it only when that app is updated, so a release that
changes the ingest needs the collector app updated as well.

## Auth

Every ingest route checks `Authorization: Bearer <CRON_SECRET>` (see `src/lib/cron/auth.ts`). The
scheduler reads `CRON_SECRET` from the same `.env` as the site and sends it on every request; it
refuses to start without one.

To trigger a job by hand, send the same header from anywhere that reaches the site:

```powershell
curl.exe -X POST -H "Authorization: Bearer $env:CRON_SECRET" https://<site>/api/ingest/aggregate
```

## Jobs

All endpoints are **POST**. The table is `JOBS` in `scripts/scheduler.ts`; change both together. The
scheduler is copied into the image at build time, so a schedule change ships with the next image.

| Job              | URL path                  | Schedule (NZ local) | Purpose                            |
| ---------------- | ------------------------- | ------------------- | ---------------------------------- |
| Realtime ingest  | `/api/ingest/at`          | every even minute   | Capture GTFS-RT arrival events     |
| Backup load      | `/api/ingest/backup`      | every odd minute    | Load polls saved during an outage  |
| GTFS static sync | `/api/ingest/gtfs/sync`   | daily 02:00         | Refresh routes + stops             |
| GTFS shapes sync | `/api/ingest/gtfs/shapes` | daily 02:10         | Refresh route shapes and timetable |
| Daily aggregate  | `/api/ingest/aggregate`   | daily 02:30         | Roll up DailyRouteSummary          |
| Cleanup          | `/api/ingest/cleanup`     | daily 03:00         | Apply retention                    |
| Cache pre-warm   | `/api/warm`               | daily 04:10         | Pre-compute the last week's days   |

The jobs run on **Auckland wall-clock time**, so the UTC hour they fire at moves with daylight
saving: 02:00 NZ is 14:00 UTC in winter (NZST, UTC+12) and 13:00 UTC in summer (NZDT, UTC+13).

The service day starts at **4am Auckland**, so the jobs scheduled between 02:00 and 03:00 all fire
while the previous service day is still running; the pre-warm at 04:10 is the one job placed after
the change, on purpose (see Notes). The daily aggregate at 02:30 therefore rolls up the last
_completed_ service day rather than the one in progress, and the cleanup at 03:00 snaps its cutoff
to a service-day start for the same reason.

What matters is the order, not the hour: cleanup must run after the aggregate, because deletion is
irreversible and the rollup reads the events the cleanup then removes.

## How the scheduler fires

- **Ticks.** It wakes just after each minute boundary and fires whatever is due without waiting on
  the previous request, so a slow poll never delays the next tick.
- **Daylight saving.** When the clocks go forward, 02:00-02:59 does not exist: sync, shapes and the
  aggregate run an hour later (03:00, 03:10, 03:30) and cleanup moves with them, so it still follows
  the aggregate and the pre-warm still lands after 4am. When the clocks go back, the repeated hour
  fires each daily job on the first pass only.
- **Spacing.** A daily job never fires sooner after the one before it than the table spaces them,
  counted from when that one actually fired. On a normal night this changes nothing.
- **Restarts.** A daily job missed by a scheduler restart still fires if the scheduler is back
  within 30 minutes of its time, and the spacing above keeps a catch-up from firing several jobs on
  one tick. A longer outage leaves the job to the next night. The fired set lives in memory, so a
  restart just after a job can repeat it; every daily job upserts or is version-gated, so a second
  run costs time and nothing else.
- **Timeouts and logs.** Each request is given 150 seconds. Every response is logged as
  `<status> <path> <ms>ms` (with the start of the body when it is not a 2xx), and a request that
  throws or times out as `ERR <path> <ms>ms <message>`. A realtime poll that answers 200 but held
  writes it could not make (the database unreachable or too slow) adds a
  `WARN <path> held N write(s) ...` line saying whether they were spooled for replay or lost. Read
  them with `docker logs` on the `scheduler` container.

## Notes

- The backup load asks the backup collector for polls it saved while the NAS was down (see
  [backup-collector.md](backup-collector.md)) and stores them as of when they were read. It does
  nothing unless `BACKUP_URL` and `BACKUP_TOKEN` are set, and writes nothing when no poll is saved.
  It shares the realtime job's lease, so it runs on the odd minutes and stops at 52 seconds
  (`RUN_BUDGET_MS` in `src/lib/feed/backup-replay.ts`): a live poll that found the lease held would
  be skipped and its readings lost. A run that found polls to load records an `IngestRun` row as
  `at/backup`, kept apart from `at` so old data never makes the health check look fresh. Once
  nothing is left, each day before yesterday that gained rows has its summary redone between
  midnight and 2am, when the reads are quick and the nightly jobs are not running.
- The realtime job is the one that fills the home page's "today" view. **Two minutes is not a free
  knob.** AT's feed is a snapshot with no history, so the interval _is_ the sampling rate: at five
  minutes each arrival's delay is measured against a position up to 2.5x staler, which degrades the
  headline figure everywhere. It would also blind short-detour detection, which needs
  `MIN_SIGHTINGS` (2, `src/lib/off-route.ts`) readings off-route - at five minutes a detour has to
  last ten. And three constants are derived from the 120s cadence: `INGEST_INTERVAL_SEC`
  (`src/lib/data/revalidate.ts`) and the client `staleTimes.dynamic` (`next.config.ts`) match it,
  and the footer's `REFRESH_MS` (`src/components/layout/DataFreshness.tsx`) is half of it. Change
  the schedule without them and the footer shows "update due now" for most of every gap.
- **An `ERR` line for the realtime job usually means the site did not answer** (restarting, or
  down). A poll past its 80s budget (`POLL_BUDGET_MS`) stops calling the database and spools what it
  holds, so it still answers well inside the 150s timeout; it records no `IngestRun` for that poll,
  and the gap it leaves is what makes the next poll drain the spool. So a missing `IngestRun` row is
  not a lost poll on its own; an `ERR` line for the same minute is.
- The slow jobs (gtfs sync, shapes, aggregate, cleanup) respond `202 { started: true }` immediately
  and finish after the response, so a `202` in the scheduler log means the job was accepted. The
  outcome is the job's own `IngestRun` row (the footer only reflects the realtime job) or the
  `website` container's logs.
- The pre-warm answers `202` once yesterday's three board aggregations are cached, then renders the
  home page's week and month views (`PERIOD_PATHS`) and every page with a day stepper after the
  response, three at a time (`PAGE_CONCURRENCY`). The day-page list is `DAY_PAGES` in
  `src/lib/cron/warm.ts` - the pages whose `SITE_PAGES` entry has `takesDay` - across the last
  `WARM_DAYS` (7) completed days, never before the archive starts. It runs at 04:10, after the 4am
  service-day change: any earlier and "yesterday" is the day before the one still running, so the
  day that has just ended goes unwarmed and the week and month views warm a range that moves at 4am.
  Adding a day-stepper page to the site means adding it there too, or its first reader each day pays
  for the cold render. It records no IngestRun; its outcome is the `[WARM] Pages warmed` or
  `[WARM] Pages failed` line in the `website` container's logs, which carries the slowest path. A
  day already cached renders in well under a second, so after the first night only yesterday's pages
  cost anything.
- The aggregate job catches up on its own: without `?date=` it rolls up yesterday plus up to three
  (`CATCH_UP_MAX_DAYS`) of the 30 days before it (`CATCH_UP_LOOKBACK_DAYS`) that have events but did
  not roll up whole, oldest first. "Whole" means the daily and hourly summaries and the trip tally's
  and vehicle set's day markers are all in place, so a night the scheduler missed, a day whose ghost
  pass failed and a day one sub-pass left incomplete are all retried. Each day records its own
  IngestRun row; a day whose sub-pass failed is recorded as failed, with the pass and its error in
  `error` and `detail.failures`. A longer gap closes three days a night; to close one at once, POST
  `?date=YYYY-MM-DD` per day (or run `scripts/backfill-aggregate.ts`), or run
  `scripts/rebuild-daily-summaries.ts` (which skips the ghost pass).
- The shapes job downloads AT's full GTFS zip (~33 MB) and parses `shapes.txt`, so it is the
  memory-heaviest of them: a freshly started collector peaked at about 1.1 GB, and a second run
  straight after it at about 1.3 GB. That is what sets the `collector` memory limit in
  `docker/collector.yaml`; watch `docker stats` around 02:10 for the figure. An out-of-memory kill
  leaves no `IngestRun` row at all, so check for a missing `gtfs/shapes`, `gtfs/lines` or
  `gtfs/timetable` row as well as a failed one. **Run it daily anyway.** The geometry does not
  "rarely change": the nine `IngestRun` rows for 11-19 September 2026 record 44,925 shapes to the
  13th, 50,293 on the 14th and 50,269 from the 16th - two changes in nine days, one of them 12% -
  and every run succeeded in 8 to 29 seconds. A weekly schedule would carry stale geometry for up to
  seven days after each change, and that degrades silently: `src/lib/route/view.ts` falls back to
  straight stop-to-stop lines wherever a shape is missing. It also stores each trip's `shapeId`,
  which the realtime job measures vehicles against to spot detours; until it has run, the realtime
  job matches a trip to its shape by id prefix instead, which is close but can pick between up to
  three variants. The same read stores each route's stopping patterns (`routePattern`, one row per
  versioned route id) from `stop_times.txt`, which the route map draws from. A route without a row
  (the school routes the zip leaves out, or a new feed version before its first sync) asks AT's API
  for its pattern instead, one call per pattern, so a missed run costs API quota rather than the
  diagram.
- The same job then builds the live map's route lines and saves them (the `network-lines-v1` row in
  `setting`), with its own `gtfs/lines` `IngestRun` row. The website only sends that row on.
  Building the lines takes over 300 MB for a few seconds, so it never happens on the website. Until
  the job has run once, the live map shows vehicles without route lines, so when a release changes
  that key, update the collector first and POST `/api/ingest/gtfs/shapes`, then update the website.
  After a failed sync the stored lines are kept and there is no `gtfs/lines` row.
- Last, the job stores AT's published timetable (`TripTimetable` and `TimetableService`, about
  39,000 trips and 80 MB with its index), which the stop and trip pages read instead of asking AT.
  It has its own `gtfs/timetable` `IngestRun` row. A night with no new timetable writes no trips and
  counts 0. A new one is written beside the old, switched to by the `gtfs-timetable` setting, and
  only then is the old one deleted, so a failed run leaves the pages on the old timetable. The job
  creates its own indexes, so this needs no `prisma db push`. It also looks up which stops the
  left-out school routes call at (`LeftOutPattern`), at most 100 AT calls a night until all are
  known.
- `/api/ingest/at` is idempotent: a unique index on `(tripId, stopId, scheduledAt)` upserts revised
  predictions onto the same stop visit, so overlapping runs are safe.
- After a deploy, `npx tsx scripts/smoke-test.ts --base-url=https://<site>` visits every page and
  endpoint against production and fails on a leaked value or an empty section.

## The AT allowance

AT allows the key 35,000 calls a week, then refuses everything until the week is up. The site, the
collector, the backup collector, CI's page tests and any dev server share it. Polls are never held
back. Everything else is capped per service day (`DAILY_CAPS` in `src/lib/feed/at-calls.ts`), so the
worst possible week, with every cap reached and the backup polling alongside the NAS, comes to
34,560. (AT's week does not start at 4am, so it can touch eight service days and use eight days of
caps.)

| Counted as  | What asks                                                       | Cap a day |
| ----------- | --------------------------------------------------------------- | --------- |
| `poll`      | The two-minute poll, two calls each time (1,440 a day)          | none      |
| `retry`     | A poll trying again after AT fails or says to slow down         | 150       |
| `sync`      | The nightly timetable jobs, up to about 450                     | 450       |
| `live`      | Vehicle positions, only when no poll has shared its own lately  | 200       |
| `alerts`    | Service alerts, 576 with the site and the collector both asking | 600       |
| `timetable` | Departures the stored timetable lacks, such as school routes    | 400       |

- The live map shows the vehicles the last poll read, so it normally makes no calls.
- Today's counts are under `atCalls` in `/api/health`. A capped count can read past its cap: the
  calls over it were never sent. The backup collector's calls are not counted.
- The limits only cover apps running this version. Update the collector before the website, or the
  map has no shared vehicles and uses its own cap.
- At a cap, those pages show less or go out of date until 4am, such as no scheduled departures. The
  log has one `[AT-CALLS] Daily cap reached` line.
- If AT ever does refuse the key, the poll's log line carries AT's own message with the time left
  ("Quota will be replenished in 17:50:10"). Polls keep trying and start recording again by
  themselves; everything else stops asking until then.
