// src/app/live/page.tsx
// Live now: every bus, train and ferry on a run right now, as a network map and
// a table of the routes running, each with how its vehicles sit against the
// on-time window. Read from AT's live feed, which the site caches for two minutes.

import { ChipGroup, ChipLink } from "@/components/Chip";
import { ModeFilter } from "@/components/filter/ModeFilter";
import { LoadingBlock } from "@/components/Loading";
import LiveMapWrapper from "@/components/map/LiveMapWrapper";
import { ModeIcon } from "@/components/ModeIcon";
import { SortHeader } from "@/components/SortHeader";
import { DataTable, ROW_CLASS } from "@/components/ui/DataTable";
import { EmptyState } from "@/components/ui/EmptyState";
import { Figure, FigureStrip } from "@/components/ui/FigureStrip";
import { OffScheduleValue } from "@/components/ui/OffScheduleValue";
import { PageHeader } from "@/components/ui/PageHeader";
import { Panel } from "@/components/ui/Panel";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { cn } from "@/lib/cn";
import { ON_TIME_WINDOW_NOTE } from "@/lib/copy";
import {
  getDirectoryRoutes,
  getRouteEndsBySlug,
  getRouteModeMap,
  type DirectoryRoute,
} from "@/lib/data";
import { logReadFailure, readFallback } from "@/lib/db";
import { getLiveVehicles } from "@/lib/feed/vehicles";
import { formatCount, formatPct } from "@/lib/format";
import { liveRoutes, liveTotals, type LiveRouteRow, type LiveSort } from "@/lib/live-routes";
import { modeWord, parseMode, type Mode } from "@/lib/mode";
import { pageMetadata } from "@/lib/og";
import { routeHref } from "@/lib/page/hrefs";
import { ROUTE_NAME_CLASS } from "@/lib/page/row";
import {
  sortRows,
  tableSort,
  type SortColumn,
  type SortDir,
  type SortKey,
  type TableSort,
} from "@/lib/page/table-sort";
import { routeDisplayName, routeSlug, routeSubtitle } from "@/lib/route/slug";
import { requestNow } from "@/lib/time/request-now";
import { buildHref, stripUnset } from "@/lib/utils";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type JSX } from "react";

// Not yet converted to a prerendered shell: this segment still reads its
// search params and its data above any Suspense boundary, so it is allowed to
// block. Removing this line is what converts the route.
export const instant = false;

export const metadata: Metadata = pageMetadata({
  path: "/live",
  title: "Live now",
  description:
    "Every Auckland bus, train and ferry on a trip right now, on a map and by route, with how many are running late.",
});

/** Query params for the live page. */
interface LiveSearchParams {
  mode?: string;
  /** The sorted column; absent is most running first. */
  sort?: string;
  /** "1" sorts the column the other way. */
  rev?: string;
  all?: string;
  /** A route number to open the map narrowed to. */
  route?: string;
}

/** The table's sortable columns; the chips above offer the first two figures too. */
const COLUMNS: SortColumn<LiveRouteRow>[] = [
  { key: "route", value: "slug", first: "asc" },
  { key: "running", value: "vehicles" },
  { key: "late", value: "late" },
  { key: "ontime", value: "onTime" },
  { key: "early", value: "early" },
  { key: "delay", value: "avgDelaySec" },
];

/** Routes the table opens with; `?all=1` lists every one. */
const TABLE_ROWS = 30;

const SORT_LABEL: Record<LiveSort, string> = {
  running: "Most running",
  late: "Most late",
};

/**
 * Live now page. The header, chips and map render at once; the figures and the
 * table wait on AT's feed in their own boundary.
 * @param root0 - Page props.
 * @param root0.searchParams - `mode`, sort (`sort`, `rev`), `all` and the map's `route`.
 * @returns Page markup.
 */
export default async function LivePage({
  searchParams,
}: {
  searchParams?: Promise<LiveSearchParams>;
}): Promise<JSX.Element> {
  const sp = (await searchParams) ?? {};
  const mode = parseMode(sp.mode);
  const all = sp.all === "1";
  // Only seeds the map's route box, so anything that is not a route number is dropped.
  const route = sp.route && /^[A-Za-z0-9-]{1,10}$/.test(sp.route) ? sp.route : null;
  // Every link off the page keeps the map's route, so a re-sort or a mode
  // change does not drop the route a reader narrowed the map to.
  const { sort, head, keep } = tableSort(sp, COLUMNS, "running", (p) =>
    buildHref("/live", {
      mode: mode ?? undefined,
      ...p,
      all: all ? "1" : undefined,
      route: route ?? undefined,
    }),
  );
  const routeOptions = await mapRouteOptions(mode);

  // On a phone the map comes straight after the heading and its mode box
  // (order 1), with the figures after it (2) and the table last (3): a screen
  // of figures and toggles above it put the map ~760px down. From sm up the
  // page reads in source order. The mode box sits under the subtitle rather
  // than in the header's right slot, which other pages keep for the date.
  return (
    <main className="flex flex-col gap-4">
      <PageHeader
        title="Live now"
        subtitle="Every bus, train and ferry on a trip right now. Refreshes every two minutes."
      >
        <div className="mt-3">
          <ModeFilter
            active={mode}
            basePath="/live"
            preservedParams={stripUnset({
              ...keep,
              all: all ? "1" : undefined,
              route: route ?? undefined,
            })}
          />
        </div>
      </PageHeader>

      <div className="max-sm:order-2">
        <Suspense fallback={<LoadingBlock label="Loading the live figures" />}>
          <LiveFigures mode={mode} />
        </Suspense>
      </div>

      <section aria-labelledby="live-map" className="space-y-3 max-sm:order-1">
        <SectionHeading id="live-map">Where they are</SectionHeading>
        <LiveMapWrapper
          mode={mode}
          initialRoute={route}
          routeOptions={routeOptions}
          className="at-card h-[min(27.5rem,65svh)] sm:h-140 lg:h-[clamp(35rem,70svh,56rem)]"
        />
        <p className="text-xs text-at-muted">
          Tap a dot for its trip and vehicle, or a line for the routes on it. Buses are the small
          dots, and each line is drawn in its route&apos;s colour. The buttons above the map show or
          hide each kind of dot and the lines, and a route number narrows the map to that route.
        </p>
      </section>

      <section aria-labelledby="live-routes" className="space-y-3 max-sm:order-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SectionHeading id="live-routes">Routes running</SectionHeading>
          <ChipGroup label="Order by">
            {(Object.keys(SORT_LABEL) as LiveSort[]).map((s) => (
              <ChipLink
                key={s}
                href={buildHref("/live", {
                  mode: mode ?? undefined,
                  sort: s === "running" ? undefined : s,
                  all: all ? "1" : undefined,
                  route: route ?? undefined,
                })}
                active={s === sort?.key}
              >
                {SORT_LABEL[s]}
              </ChipLink>
            ))}
          </ChipGroup>
        </div>
        <Suspense fallback={<LoadingBlock label="Loading the routes running" />}>
          <LiveTable mode={mode} sort={sort} head={head} keep={keep} all={all} mapRoute={route} />
        </Suspense>
      </section>

      <p className="text-xs text-at-muted max-sm:order-3">
        Each vehicle is placed on the same on-time window as the rest of the site, from the delay
        AT&apos;s trip feed gives for its next stop. {ON_TIME_WINDOW_NOTE} Vehicles between trips
        are left out, and one with no delay in the feed counts as running but in no band.
      </p>
    </main>
  );
}

/**
 * Suggestions for the map's route box: every current route of the page's mode,
 * one per slug, labelled with its end points where the patterns name them. Both
 * reads are cached for hours, and a failure only loses the suggestions.
 * @param mode - The page's mode filter, or null for every mode.
 * @returns Slug and label pairs, in the directory's short-name order.
 */
async function mapRouteOptions(mode: Mode | null): Promise<{ slug: string; label: string }[]> {
  const [directory, ends] = await Promise.all([
    getDirectoryRoutes().catch(readFallback("directory-routes", [])),
    getRouteEndsBySlug().catch(readFallback<Record<string, string>>("route-ends", {})),
  ]);
  const seen = new Set<string>();
  const options: { slug: string; label: string }[] = [];
  for (const r of directory) {
    if (mode && r.mode !== mode) continue;
    const slug = routeSlug(r.routeId);
    if (seen.has(slug)) continue;
    seen.add(slug);
    options.push({ slug, label: ends[slug] ?? routeSubtitle(r) ?? routeDisplayName(r) });
  }
  return options;
}

/**
 * The feed folded into route rows for one mode. Throws when either source is
 * down - AT's feed or the database behind the mode map - so each caller can say
 * so in its own place.
 * @param mode - The mode filter.
 * @param sort - The table's sort; level rows keep the most-running order.
 * @returns The rows.
 */
async function loadRows(mode: Mode | null, sort: TableSort | null): Promise<LiveRouteRow[]> {
  const [vehicles, modes] = await Promise.all([getLiveVehicles(), getRouteModeMap()]);
  const rows = sortRows(liveRoutes(vehicles, modes, "running"), COLUMNS, sort);
  return mode ? rows.filter((r) => r.mode === mode) : rows;
}

/**
 * The share of a count in a total, as a percentage.
 * @param n - The count.
 * @param total - The total.
 * @returns "12.5%", or null for an empty total.
 */
function pct(n: number, total: number): string | null {
  return total > 0 ? formatPct((n / total) * 100) : null;
}

/**
 * The figure strip: vehicles and routes running, and how the timed ones split.
 * @param props - Component props.
 * @param props.mode - The mode filter.
 * @returns The strip.
 */
async function LiveFigures({ mode }: { mode: Mode | null }): Promise<JSX.Element> {
  // The feed's age check reads the clock, which only a real request may do.
  await requestNow();
  let rows: LiveRouteRow[];
  try {
    rows = await loadRows(mode, null);
  } catch (err) {
    // loadRows reads the route mode map from the database as well as AT's feed,
    // so this catches an outage of either. Naming AT would blame a third party
    // for what may be this site's own database, and the log is what makes the
    // database case visible at all - the reader still gets the page.
    logReadFailure("live-figures", err);
    return (
      <EmptyState>
        The live figures could not be read just now. Try again in a couple of minutes.
      </EmptyState>
    );
  }
  const t = liveTotals(rows);
  const timed = t.late + t.onTime + t.early;
  // The shares are of the vehicles the feed gives a delay for, not of every one
  // on a trip, so the note names that base in the mode's own word.
  const timedNoun = mode ? modeWord(mode, true) : "vehicles";
  const figures: Array<{
    label: string;
    short: string;
    value: string;
    note?: string | null;
    tone?: string;
  }> = [
    { label: "On a trip", short: "On a trip", value: formatCount(t.vehicles) },
    { label: "Routes running", short: "Routes", value: formatCount(t.routes) },
    {
      label: "On time",
      short: "On time",
      value: formatCount(t.onTime),
      note: pct(t.onTime, timed),
      tone: "text-at-ontime",
    },
    {
      label: "Late",
      short: "Late",
      value: formatCount(t.late),
      note: pct(t.late, timed),
      tone: "text-at-late",
    },
    {
      label: "Early",
      short: "Early",
      value: formatCount(t.early),
      note: pct(t.early, timed),
      tone: "text-at-early-strong",
    },
  ];
  return (
    <>
      {/* A phone gets the five figures as one compact row, with the shares'
          base said once under it, rather than a 540px two-column strip. */}
      <div className="sm:hidden">
        <Panel as="dl" className="grid grid-cols-5 text-center">
          {figures.map((f) => (
            <div key={f.label} className="min-w-0 px-1 py-2">
              <dt className="truncate text-xs text-at-muted">{f.short}</dt>
              <dd className={cn("text-base font-semibold tabular-nums", f.tone ?? "text-at-ink")}>
                {f.value}
              </dd>
              {f.note && <dd className="text-xs text-at-muted tabular-nums">{f.note}</dd>}
            </div>
          ))}
        </Panel>
        {timed > 0 && (
          <p className="mt-1 text-xs text-at-muted">
            Shares are of the {formatCount(timed)} {timedNoun} reporting a time.
          </p>
        )}
      </div>
      <FigureStrip className="max-sm:hidden">
        {figures.map((f) => (
          <Figure
            key={f.label}
            label={f.label}
            className={f.tone}
            // A blank note under the counts keeps their values level with the bands'.
            note={
              f.note === undefined
                ? undefined
                : f.note
                  ? `${f.note} of ${timedNoun} reporting a time`
                  : " "
            }
          >
            {f.value}
          </Figure>
        ))}
      </FigureStrip>
    </>
  );
}

/**
 * The routes running, one row each.
 * @param props - Component props.
 * @param props.mode - The mode filter.
 * @param props.sort - The table's sort.
 * @param props.head - Each column heading's link and direction.
 * @param props.keep - The params that keep the sort, for Show all.
 * @param props.all - List every route rather than the first page.
 * @param props.mapRoute - The route the map is narrowed to, or null for every route.
 * @returns The table.
 */
async function LiveTable({
  mode,
  sort,
  head,
  keep,
  all,
  mapRoute,
}: {
  mode: Mode | null;
  sort: TableSort | null;
  head: (key: SortKey) => { href: string; dir: SortDir | null };
  keep: Record<string, string | undefined>;
  all: boolean;
  mapRoute: string | null;
}): Promise<JSX.Element> {
  await requestNow();
  let rows: LiveRouteRow[];
  // Slug > directory row, for the line name and for AT's line colour on the icon.
  let routes: Map<string, DirectoryRoute>;
  try {
    const [r, directory] = await Promise.all([
      loadRows(mode, sort),
      getDirectoryRoutes().catch(readFallback("directory-routes", [])),
    ]);
    rows = r;
    routes = new Map(directory.map((d) => [routeSlug(d.routeId), d]));
  } catch (err) {
    // Same pair of sources as LiveFigures above, so the same reasoning applies.
    logReadFailure("live-routes", err);
    return <EmptyState>No live positions to list: they could not be read just now.</EmptyState>;
  }
  if (rows.length === 0) {
    return (
      <EmptyState>
        Nothing is on a trip right now. Late at night the network runs few or no trips.
      </EmptyState>
    );
  }
  const shown = all ? rows : rows.slice(0, TABLE_ROWS);
  return (
    <div className="space-y-3">
      <DataTable caption="Routes running now">
        <thead>
          <tr className="at-th-row">
            <SortHeader {...head("route")} align="left">
              Route
            </SortHeader>
            <SortHeader {...head("running")}>Running</SortHeader>
            <SortHeader {...head("ontime")} className="hidden sm:table-cell">
              On time
            </SortHeader>
            <SortHeader {...head("late")}>Late</SortHeader>
            <SortHeader {...head("early")} className="hidden sm:table-cell">
              Early
            </SortHeader>
            <SortHeader {...head("delay")} className="hidden md:table-cell">
              Early or late
            </SortHeader>
            <th scope="col" className="w-px p-3">
              <span className="sr-only">Map</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const named = { ...routes.get(r.slug), slug: r.slug };
            const subtitle = routeSubtitle(named);
            const name = routeDisplayName(named);
            // The map box matches a route number ignoring case, as the URL may.
            const onMap = mapRoute !== null && mapRoute.toUpperCase() === r.slug.toUpperCase();
            return (
              <tr key={r.slug} className={cn(ROW_CLASS, onMap && "bg-at-shore-pale")}>
                <th scope="row" className="p-3 text-left font-normal">
                  <Link href={routeHref(r.slug)} className="group flex min-w-0 items-center gap-2">
                    <ModeIcon
                      mode={r.mode}
                      shortName={named.shortName ?? r.slug}
                      longName={named.longName}
                      colour={named.colour}
                      className="h-4 w-4 shrink-0"
                    />
                    <span className={ROUTE_NAME_CLASS}>{name}</span>
                    {subtitle && (
                      <span className="hidden truncate text-at-muted sm:inline">{subtitle}</span>
                    )}
                  </Link>
                </th>
                <td className="p-3 text-right tabular-nums">{r.vehicles}</td>
                <td className="hidden p-3 text-right tabular-nums sm:table-cell">{r.onTime}</td>
                <td className={cn("p-3 text-right tabular-nums", r.late > 0 && "text-at-late")}>
                  {r.late}
                </td>
                <td className="hidden p-3 text-right tabular-nums sm:table-cell">{r.early}</td>
                <td className="hidden p-3 text-right whitespace-nowrap md:table-cell">
                  <OffScheduleValue signedSec={r.avgDelaySec} absSec={null} mode={r.mode} />
                </td>
                <td className="py-1 pr-3 pl-1 text-right">
                  {/* The route name opens the route's page; this narrows the map
                      above to the route, or with it already narrowed, widens it
                      back to every route. */}
                  <Link
                    href={`${buildHref("/live", {
                      mode: mode ?? undefined,
                      ...keep,
                      all: all ? "1" : undefined,
                      route: onMap ? undefined : r.slug,
                    })}#live-map`}
                    aria-current={onMap ? "true" : undefined}
                    className={cn("chip px-2 text-xs", onMap ? "chip-on" : "chip-off")}
                  >
                    {onMap ? (
                      <>
                        All<span className="sr-only"> routes on the map</span>
                      </>
                    ) : (
                      <>
                        Map<span className="sr-only"> route {name}</span>
                      </>
                    )}
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </DataTable>
      {shown.length < rows.length && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-at-muted tabular-nums">
            Showing {shown.length} of {rows.length} routes
          </p>
          <ChipLink
            href={buildHref("/live", {
              mode: mode ?? undefined,
              ...keep,
              all: "1",
            })}
          >
            Show all
          </ChipLink>
        </div>
      )}
    </div>
  );
}
