# Backup collector

AT's live feed has no history, so every poll missed while the NAS is down is lost for good. The
backup collector (`backup/worker.ts`) is a Cloudflare Worker that covers those gaps. On odd minutes
it reads `/api/health`; when the site is unreachable, the database is down, or the last poll is over
90 seconds old, it reads AT's two feeds itself and saves them to an R2 bucket. When the NAS is back,
the backup load job ([cron-setup.md](cron-setup.md)) stores them with their original times and
deletes them. Only the data is covered: the site itself is still down while the NAS is.

Not recovered: stop closures, the alert shown against a detour, and when a vehicle was last seen.

It uses the same AT key as the NAS, at the same two calls every two minutes (about 10,000 a week of
the 35,000 allowed). If only the website is down, both poll and that doubles. Every other call is
capped to leave room for this (see [cron-setup.md](cron-setup.md)).

## Setting it up

From the dev PC, in `backup/`. Do this while the NAS is collecting: deployed during an outage, it
starts calling AT at once.

```powershell
npx wrangler@4 login
npx wrangler@4 r2 bucket create at-route-backup
npx wrangler@4 r2 bucket lifecycle add at-route-backup expire-polls --expire-days 5
npx wrangler@4 deploy
npx wrangler@4 secret put AT_API_KEY
npx wrangler@4 secret put BACKUP_TOKEN    # any long random string, 32 characters or more
```

Then add `BACKUP_URL` (the `https://at-route-backup.<account>.workers.dev` address the deploy
prints) and the same `BACKUP_TOKEN` to the NAS `.env`, and update **both** TrueNAS apps.

## Checking it

- `npx wrangler@4 tail` while the NAS is up should show a run every two minutes that logs nothing. A
  `[BACKUP] Saved` line then means the Worker cannot read the health page, for example because a
  Cloudflare bot rule is blocking it.
- In the Cloudflare dashboard, look at the Worker's CPU time for runs that saved something. The free
  plan stops a run at 10 ms, which shows as `exceededCpu` with no `[BACKUP]` line.
- Stop the collector app for 20 minutes. About ten polls should be saved, the first a minute after
  the first missed one. Start it again: the scheduler's `200 /api/ingest/backup` runs load them, and
  the collector logs `[BACKUP] Replay` with the counts.

## How long it lasts

Each saved poll's size is in the Worker's log. R2's free plan holds 10 GB and there are 720 polls a
day, so the 5-day expiry above keeps it under the limit at up to about 2.5 MB a poll. Shorten it if
they turn out bigger; at 2 MB, 6 days fits.

## After a long outage

- Days before yesterday have their summaries redone between midnight and 2am. Yesterday's is redone
  by the nightly aggregate as usual.
- If AT changed its timetable while the NAS was down, the new trips are not in the database until
  the next 2am sync, so their first and last stops load unmarked. Run
  `scripts/backfill-departures.ts` and `scripts/backfill-last-stops.ts` for those days, then
  aggregate them again.
