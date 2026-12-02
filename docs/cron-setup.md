# Scheduled ingest (cron-job.org)

> Self-hosted, the `scheduler` service in `docker/compose.yaml` (`scripts/scheduler.ts`) runs this
> same table instead of cron-job.org. The schedule and the notes below apply to both.

The ingest endpoints are triggered by an external scheduler instead of Vercel Cron (the Hobby plan
caps cron jobs at 2/day, and this project needs four — one of them every couple of minutes).
[cron-job.org](https://cron-job.org/) (free) calls the endpoints over HTTPS on a schedule.

## Prerequisites

1. Deploy the app to Vercel and note the production URL (e.g. `https://your-app.vercel.app`).
2. Set these environment variables in the Vercel project (Settings > Environment Variables), since
   the functions read them at runtime:
   - `DATABASE_URL` - the MongoDB connection string.
   - `AT_API_KEY` - Auckland Transport API key (needed by `/api/ingest/at`).
   - `CRON_SECRET` - a long random string; cron-job.org sends it as the bearer token.

## Auth

Every ingest route checks `Authorization: Bearer <CRON_SECRET>` (see `src/lib/cron/auth.ts`). In
each cron-job.org job, add a request header:

```
Authorization: Bearer <CRON_SECRET>
```

(Use the same value as the `CRON_SECRET` env var in Vercel.)

## Deployment protection blocks the scheduler

`CRON_SECRET` is checked inside the app, which the request only reaches if Vercel lets it through
first. With Vercel Authentication (SSO) enabled, every `*.vercel.app` URL answers `302` to
`vercel.com/sso-api` and no route ever runs; cron-job.org records the 302 as a result, so the jobs
look scheduled while nothing ingests.

Check Settings > Deployment Protection. The common setting is "all except custom domains", which
protects nothing only once a custom domain exists - on a project with no custom domain it covers
every URL, including production. Either attach a custom domain and point the jobs at it, disable SSO
protection, or append a protection-bypass secret to each job URL. The same "Protection Bypass for
Automation" secret, stored as the repository secret `VERCEL_AUTOMATION_BYPASS_SECRET`, lets the
post-deploy smoke workflow reach a protected deployment.

## Jobs

All endpoints are **POST**. Create one cron-job.org job per row.

| Job              | URL path                  | Method | Schedule (NZ local) | Purpose                          |
| ---------------- | ------------------------- | ------ | ------------------- | -------------------------------- |
| Realtime ingest  | `/api/ingest/at`          | POST   | every 2 minutes     | Capture GTFS-RT arrival events   |
| GTFS static sync | `/api/ingest/gtfs/sync`   | POST   | daily 02:00         | Refresh routes + stops           |
| GTFS shapes sync | `/api/ingest/gtfs/shapes` | POST   | daily 02:10         | Refresh route geometry (shapes)  |
| Daily aggregate  | `/api/ingest/aggregate`   | POST   | daily 02:30         | Roll up DailyRouteSummary        |
| Cleanup          | `/api/ingest/cleanup`     | POST   | daily 03:00         | Apply retention                  |
| Cache pre-warm   | `/api/warm`               | POST   | daily 04:10         | Pre-compute the last week's days |

Full URL = `https://<your-app>.vercel.app` + the path above.

The jobs are scheduled in **NZ local time**, so the UTC hour they fire at moves with daylight
saving: 02:00 NZ is 14:00 UTC in winter (NZST, UTC+12) and 13:00 UTC in summer (NZDT, UTC+13).
Recorded `IngestRun` rows for 11-15 September 2026 agree - sync at 14:00, shapes at 14:10, aggregate
at 14:30 and cleanup at 15:00 UTC, every one of them NZST. An earlier version of this table gave the
summer UTC hours as if they were fixed, which read as an hour of drift for half the year. Document
the local time, which does not move.

The service day starts at **4am Auckland**, so the jobs scheduled between 02:00 and 03:00 all fire
while the previous service day is still running; the pre-warm at 04:10 is the one job placed after
the change, on purpose (see Notes). That is deliberate and the 4am move does not change it: 02:30 is
before both the old 5am boundary and the new 4am one, so the daily aggregate still rolls up the last
_completed_ service day rather than the one in progress. The cleanup at 03:00 snaps its cutoff to a
service-day start for the same reason.

What matters is the order, not the hour: cleanup must run after the aggregate, because deletion is
irreversible and the rollup reads the events the cleanup then removes.

## Notes

- The realtime job is the one that fills the home page's "today" view. **Two minutes is not a free
  knob.** AT's feed is a snapshot with no history, so the interval _is_ the sampling rate: at five
  minutes each arrival's delay is measured against a position up to 2.5x staler, which degrades the
  headline figure everywhere. It would also blind short-detour detection, which needs
  `MIN_SIGHTINGS` (2, `src/lib/off-route.ts`) readings off-route - at five minutes a detour has to
  last ten. And three constants are pinned to the 120s cadence: `INGEST_INTERVAL_SEC`
  (`src/lib/feed/ingest-run.ts`), the client `staleTimes.dynamic` (`next.config.ts`) and the
  footer's `REFRESH_MS` (`src/components/layout/DataFreshness.tsx`). Change the schedule without
  them and the footer shows "update due now" for most of every gap. If invocations must come down,
  move those four together and accept the coarser figures.
- **A failure notice from cron-job.org on the realtime job is usually not a failure.** Of 8,617
  polls to 22 Sep 2026, none failed server-side, but 337 (3.9%) ran past the scheduler's 30s drop
  and 35 past 60s - the poll finishes and records its `IngestRun` regardless. Check the endpoint's
  last `IngestRun` row before treating one as real.
- The slow jobs (gtfs sync, shapes, aggregate, cleanup) respond `202 { started: true }` immediately
  and finish after the response - cron-job.org drops requests at 30 s, and these can run for
  minutes. A cron-job.org "success" therefore means the job was accepted; check the footer freshness
  indicator (IngestRun) or the Vercel function logs for the actual outcome.
- The pre-warm answers `202` once yesterday's three board aggregations are cached, then renders the
  home page's week and month views (`PERIOD_PATHS`) and every page with a day stepper after the
  response, three at a time (`PAGE_CONCURRENCY`). The day-page list is `DAY_PAGES` in
  `src/lib/cron/warm.ts` - the pages whose `SITE_PAGES` entry has `takesDay` - across the last
  `WARM_DAYS` (7) completed days, never before the archive starts. It runs at 04:10, after the 4am
  service-day change: any earlier and "yesterday" is the day before the one still running, so the
  day that has just ended goes unwarmed and the week and month views warm a range that moves at 4am.
  Adding a day-stepper page to the site means adding it there too, or its first reader each day pays
  for the cold render. It records no IngestRun; its outcome is the `[WARM] Pages warmed` or
  `[WARM] Pages failed` line in the Vercel function logs, which carries the slowest path. A day
  already cached renders in well under a second, so after the first night only yesterday's pages
  cost anything.
- The aggregate job catches up on its own: without `?date=` it rolls up yesterday plus any of the
  two days before it that have events but no summary yet (a night the cron missed, or a day whose
  ghost pass failed). Each day records its own IngestRun row. A longer gap closes over successive
  nights; to close one at once, POST `?date=YYYY-MM-DD` per day or run
  `scripts/rebuild-daily-summaries.ts` (which skips the ghost pass).
- The shapes job downloads AT's full GTFS zip (~33 MB) and parses `shapes.txt`, so it is the
  memory-heaviest of the six. Peak memory is only in the Vercel runtime logs, and the Hobby plan
  keeps those for **one hour** - a 02:10 run leaves nothing to read by 03:10. Use `IngestRun`
  duration as the standing health signal instead (an out-of-memory kill lands there as a failed
  run), and trigger the endpoint by hand if you want the memory figure. **Run it daily anyway.** The
  geometry does not "rarely change": the nine `IngestRun` rows for 11-19 September record 44,925
  shapes to the 13th, 50,293 on the 14th and 50,269 from the 16th - two changes in nine days, one of
  them 12% - and every run succeeded in 8 to 29 seconds. A weekly schedule would carry stale
  geometry for up to seven days after each change, and that degrades silently:
  `src/lib/route/view.ts` falls back to straight stop-to-stop lines wherever a shape is missing. It
  also stores each trip's `shapeId`, which the realtime job measures vehicles against to spot
  detours; until it has run, the realtime job matches a trip to its shape by id prefix instead,
  which is close but can pick between up to three variants. The same read stores each route's
  stopping patterns (`routePattern`, one row per versioned route id) from `stop_times.txt`, which
  the route map draws from. A route without a row (the school routes the zip leaves out, or a new
  feed version before its first sync) asks AT's API for its pattern instead, one call per pattern,
  so a missed run costs API quota rather than the diagram.
- `/api/ingest/at` is idempotent: a unique index on `(tripId, stopId, scheduledAt)` upserts revised
  predictions onto the same stop visit, so overlapping runs are safe.
- `/api/ingest/gtfs/routes` and `/api/ingest/gtfs/stops` no longer exist; a scheduler entry for
  either should point at `/api/ingest/gtfs/sync?force=1`, which runs both halves.
- After a deploy, `npx tsx scripts/smoke-test.ts --base-url=https://<your-app>.vercel.app` visits
  every page and endpoint against production and fails on a leaked value or an empty section.
- cron-job.org's free tier supports down to 1-minute intervals and custom headers.
