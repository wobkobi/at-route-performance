// scripts/smoke-test.ts
// Optionally builds the Next.js app, starts the standalone server,
// then visits every public page with Puppeteer to collect console errors, failed
// responses, and navigation timing. App Router pages are auto-discovered; the
// dynamic route/stop pages (which need a live id) are added explicitly, with a
// real stop id discovered from the home page at runtime.
//
// Usage:
//   npx tsx scripts/smoke-test.ts              # build > start > test
//   npx tsx scripts/smoke-test.ts --skip-build # start > test (reuse existing .next)
//   npx tsx scripts/smoke-test.ts --port=3001
//   npx tsx scripts/smoke-test.ts --base-url=http://127.0.0.1:3000   # a server already running
//
// Exit codes:
//   0  all pages loaded without errors
//   1  one or more pages had console errors or failed to load

import { execSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import puppeteer, { type Browser } from "puppeteer";
import { DATA_START_DAY, DATA_START_LABEL, DATA_START_SHORT } from "../src/lib/time/data-start";
import { nzServiceDayString, shiftDays } from "../src/lib/time/service-day";

/* ------------------------------------------------------------------ types */

interface PageResult {
  path: string;
  name: string;
  status: "pass" | "fail" | "error";
  ttfbMs: number | null;
  fcpMs: number | null;
  loadMs: number | null;
  /** The HTML document's decoded size, streamed figures included. */
  docBytes: number | null;
  errors: string[];
}

interface PageSpec {
  path: string;
  name: string;
  /** Console error / response-URL substrings to ignore for this page. */
  ignoreErrors?: string[];
  /** Text the rendered page must contain. */
  mustContain?: string[];
  /** Text the rendered page must not contain, beyond {@link FORBIDDEN_TEXT}. */
  mustNotContain?: string[];
  /** The path (with query) the browser must end on; the requested path by default. */
  expectFinalPath?: string;
  /** The status the document itself is expected to answer (a 404 page); under 400 by default. */
  expectStatus?: number;
  /** Only meaningful once the archive's first day is in the past (skipped until then). */
  pastFirstDay?: boolean;
}

/* --------------------------------------------------------------- constants */

/**
 * Friendly names for auto-discovered static pages, keyed by URL path. Anything
 * not listed uses the auto-generated Title-Cased name.
 */
const PAGE_OVERRIDES: Record<
  string,
  Pick<PageSpec, "name" | "ignoreErrors" | "expectFinalPath">
> = {
  "/": { name: "Home" },
  "/routes": { name: "Routes" },
  "/cancellations": { name: "Cancellations" },
  "/shame": { name: "Shame (redirects to trips)", expectFinalPath: "/shame/trip" },
};

/**
 * Explicit dynamic-route samples. Auto-discovery skips `[id]` segments (no id to
 * fabricate), so the route page is exercised here with real ids; a stop id is
 * discovered from the home page at runtime and appended in {@link dynamicPages}.
 */
const DYNAMIC_SAMPLES: ReadonlyArray<PageSpec> = [
  { path: "/route/NX1", name: "Route NX1", mustContain: ["Route map"] },
  { path: "/route/65", name: "Route 65" },
  { path: "/route/NX1?heading=0", name: "Route NX1 (one direction)" },
  { path: "/route/NX1?window=week", name: "Route NX1 (week)", mustContain: ["Last 7 days"] },
  { path: "/?window=week", name: "Home (week)", mustContain: ["Last 7 days"] },
  { path: "/?window=month", name: "Home (month)" },
  { path: "/routes?window=week&area=north", name: "Routes (week, North Shore)" },
  { path: "/cancellations?window=week", name: "Cancellations (week)" },
  { path: "/shame/trip?window=week", name: "Shame trips (week)" },
  { path: "/shame/route?window=week", name: "Shame routes (week)" },
  { path: "/shame/stop?window=week", name: "Shame stops (week)" },
  {
    path: `/shame/stop?day=${shiftDays(DATA_START_DAY, -2)}`,
    name: "Shame stops (day before the archive)",
    pastFirstDay: true,
    expectFinalPath: `/shame/stop?day=${DATA_START_DAY}`,
  },
  {
    path: `/?day=${DATA_START_DAY}`,
    name: "Home (first day on record)",
    pastFirstDay: true,
    mustContain: [
      `Records start ${DATA_START_LABEL}`,
      "first day",
      "This is the first day on record",
    ],
  },
  {
    path: `/?window=month&period=${DATA_START_DAY.slice(0, 7)}`,
    name: "Home (first month, partial)",
    mustContain: [`(from ${DATA_START_SHORT})`],
  },
  {
    path: "/?window=month&period=2026-09",
    name: "Home (month before the archive)",
    expectFinalPath: "/?window=month",
  },
  {
    path: "/nonexistent",
    name: "404 page",
    expectStatus: 404,
    mustContain: ["Page not found", "All routes"],
  },
];

/**
 * The attribute the "No data yet" screen (src/components/ui/NoDataYet.tsx) puts on
 * its root, shown by every data page while nothing has been collected at all.
 */
const NO_DATA_MARKER = "data-no-data";

/** The screen's own line, which an empty-archive run expects on every data page. */
const NO_DATA_TEXT = "No data has been collected yet";

/**
 * Page paths that never show the "No data yet" screen: they read AT's feeds or the
 * timetable rather than the archive, or are not data pages at all.
 */
const NOT_ARCHIVE_PATHS = ["/live", "/alerts", "/shame", "/nonexistent"];

/**
 * Whether the server has nothing collected at all, read from whether its home page
 * shows the "No data yet" screen. Fails open: an unreadable home page runs the
 * normal checks, which then report it.
 * @param baseUrl - The running server's base URL.
 * @returns True when the archive is empty.
 */
async function archiveIsEmpty(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return (await res.text()).includes(NO_DATA_MARKER);
  } catch {
    return false;
  }
}

/**
 * A page's spec for an empty archive. A data page shows the "No data yet" screen
 * before it reads anything, so it answers its own URL with that line instead of
 * its usual content or redirect.
 * @param spec - The page's normal spec.
 * @returns The spec to check against an empty archive.
 */
function emptyArchiveSpec(spec: PageSpec): PageSpec {
  const pathname = spec.path.split("?")[0] ?? spec.path;
  if (NOT_ARCHIVE_PATHS.includes(pathname)) return spec;
  return { ...spec, mustContain: [NO_DATA_TEXT], expectFinalPath: undefined };
}

/**
 * Text that must never appear in a rendered page: a formatter or a template
 * that leaked a raw value. Checked against `document.body.innerText`, so
 * script bundles do not count.
 */
const FORBIDDEN_TEXT: ReadonlyArray<string> = [
  "NaN",
  "undefined",
  'No routes match ""',
  "Invalid Date",
  "[object Object]",
];

/**
 * Public endpoints fetched directly: each must answer 200 with a JSON body.
 * /api/health answers 503 whenever no ingest has landed in the last ten minutes,
 * which is every fresh or CI database, so it passes on 503 too as long as the
 * body says the database itself is up.
 */
const API_CHECKS: ReadonlyArray<{
  path: string;
  nonEmptyArray?: boolean;
  staleOk?: boolean;
}> = [
  { path: "/api/health", staleOk: true },
  { path: "/api/routes", nonEmptyArray: true },
  { path: "/api/freshness" },
  { path: "/api/routes/top?limit=" },
];

/** Discovered URL paths to skip (internal-only or un-testable surfaces). */
const SKIP_PATHS: ReadonlySet<string> = new Set([]);

/** App router page files - first match wins per directory. */
const PAGE_FILE_NAMES: ReadonlyArray<string> = ["page.tsx", "page.ts", "page.jsx", "page.js"];

/** Root of the App Router tree. */
const APP_DIR = path.join("src", "app");

/**
 * Warn (but don't fail) when a page takes longer than this to finish loading. Measured on
 * load, not TTFB: the prerendered shell arrives before any figure is read, and only the load
 * event waits for the stream that carries the database reads. Set above the normal render time
 * so the marker flags a real regression.
 */
const LOAD_WARN_MS = 5_000;

/**
 * Fail when a page takes longer than this to load - a true hang. Set well above
 * the cold-cache render of the heaviest pages (the home page's week and month
 * views run aggregations the first time they are hit), so slow-but-working pages
 * warn rather than fail.
 */
const LOAD_FAIL_MS = 45_000;

/**
 * Warn when a page's HTML document is larger than this. The streamed figures
 * travel inside the document, so a component that sends far more than it shows
 * (a route list inlined into every page, say) shows up here before it shows up
 * as a slow page.
 */
const DOC_WARN_BYTES = 1_000_000;

/** Per-page navigation timeout (heavy pages render slowly on a cold cache). */
const NAV_TIMEOUT_MS = 60_000;

/** Resource URL substrings expected to 404 (the missing favicon). */
const IGNORE_404_URLS = ["/favicon.ico"];

/**
 * Chrome echoes every 4xx/5xx sub-resource as a console error starting with
 * this. The response handler already records those with the real URL, so an
 * echo counts only when no response event was seen for its URL. Any other
 * "Failed to load resource" message (a net::ERR_* failure such as a blocked,
 * aborted or unresolved request) never produces a response event and is kept.
 */
const STATUS_ECHO_PREFIX = "Failed to load resource: the server responded with a status of";

/** Timeout for the direct fetches (samples, endpoints), so a hung request cannot stall the run. */
const FETCH_TIMEOUT_MS = 30_000;

/* ---------------------------------------------------------------- helpers */

/**
 * Note a dynamic sample that could not be found, so a run that visits fewer
 * pages than usual says so instead of passing quietly with less coverage.
 * @param what - The sample that is missing.
 */
function warnMissingSample(what: string): void {
  console.log(`  (no ${what} found; that page is not visited)`);
}

/**
 * Title-cases the final segments of a route for the default display name.
 * @param route - Discovered URL path (e.g. "/cancellations").
 * @returns Friendly name (e.g. "Cancellations", or "Home" for "/").
 */
function routeToName(route: string): string {
  if (route === "/") return "Home";
  return route
    .replace(/^\//, "")
    .split("/")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

/**
 * Walks the App Router tree and turns every `page.{tsx,ts,jsx,js}` into a route.
 * Route groups `(...)` are stripped; dynamic segments `[id]` are skipped (no
 * sample id); {@link SKIP_PATHS} are filtered; API `route.ts` files never match.
 * @returns Discovered static routes, sorted by path.
 */
function discoverPages(): PageSpec[] {
  const pages: PageSpec[] = [];
  const seen = new Set<string>();

  /**
   * Record the route for any directory with a page file, then recurse.
   * @param dir - Absolute filesystem path being inspected.
   * @param segments - URL segments accumulated from the App Router root.
   */
  const walk = (dir: string, segments: string[]): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    const hasPage = entries.some((e) => e.isFile() && PAGE_FILE_NAMES.includes(e.name));
    if (hasPage) {
      const cleanSegments = segments.filter((s) => !s.startsWith("("));
      const hasDynamic = cleanSegments.some((s) => s.includes("[") || s.includes("]"));
      if (!hasDynamic) {
        const route = "/" + cleanSegments.join("/");
        const normalised = route === "/" ? "/" : route.replace(/\/$/, "");
        if (!SKIP_PATHS.has(normalised) && !seen.has(normalised)) {
          seen.add(normalised);
          const override: Partial<(typeof PAGE_OVERRIDES)[string]> =
            PAGE_OVERRIDES[normalised] ?? {};
          pages.push({
            path: normalised,
            name: override.name ?? routeToName(normalised),
            ignoreErrors: override.ignoreErrors,
            expectFinalPath: override.expectFinalPath,
          });
        }
      }
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("_")) continue; // Next.js private folders.
      walk(path.join(dir, entry.name), [...segments, entry.name]);
    }
  };

  walk(APP_DIR, []);
  return pages.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The first link matching a pattern in a page's HTML, or null when the page is
 * unreachable or has none.
 * @param baseUrl - The running server's base URL.
 * @param path - The page to read.
 * @param pattern - The href pattern to look for.
 * @returns The matched href, or null.
 */
async function firstLink(baseUrl: string, path: string, pattern: RegExp): Promise<string | null> {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return (await res.text()).match(pattern)?.[0] ?? null;
  } catch {
    // An unreachable page is reported by that page's own check.
    return null;
  }
}

/**
 * Build the dynamic-route sample list: the static {@link DYNAMIC_SAMPLES} plus
 * pages whose ids only exist at runtime: a stop from the home page, a run from
 * the NX1 trip board, the first train line in the directory and one of its
 * stations (the `station:` id form that the platform collapse mints, which the
 * page links percent-encoded).
 * @param baseUrl - The running server's base URL.
 * @returns Dynamic page specs to visit.
 */
async function dynamicPages(baseUrl: string): Promise<PageSpec[]> {
  // On the archive's first day `?day=` names today, which the site drops, and
  // before it the day does not exist yet, so the first-day samples only hold
  // from the next service day on.
  const firstDayNotPast = nzServiceDayString() <= DATA_START_DAY;
  const pages = DYNAMIC_SAMPLES.filter((s) => !(s.pastFirstDay && firstDayNotPast));
  const stop = await firstLink(baseUrl, "/", /\/stop\/[^"'?\\]+/);
  if (stop) pages.push({ path: stop, name: "Stop detail" });
  else warnMissingSample("stop link on the home page");
  const trip = await firstLink(baseUrl, "/route/NX1", /\/route\/NX1\/trip\/[^"'?\\]+/);
  if (trip) pages.push({ path: trip, name: "Trip detail", mustContain: ["Back to"] });
  else warnMissingSample("trip link on the NX1 board");
  try {
    const res = await fetch(`${baseUrl}/api/routes`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const routes = (await res.json()) as { routeId: string; mode: string }[];
    const train = routes.find((r) => r.mode === "TRAIN");
    if (!train) {
      warnMissingSample("train line in the directory");
      return pages;
    }
    const slug = train.routeId.replace(/-\d+$/, "");
    pages.push({ path: `/route/${encodeURIComponent(slug)}`, name: `Route ${slug} (train)` });
    const station = await firstLink(
      baseUrl,
      `/route/${encodeURIComponent(slug)}`,
      /\/stop\/station(?::|%3A)[^"'?\\]+/,
    );
    if (station) pages.push({ path: station, name: "Train station" });
    else warnMissingSample(`station link on the ${slug} page`);
  } catch {
    // The directory endpoint is checked on its own below.
    console.log("  (directory unreadable; the train line and station pages are not visited)");
  }
  return pages;
}

/**
 * Fetch each public endpoint and report it like a page: status 200 with a JSON
 * body, and a non-empty array where one is expected.
 * @param baseUrl - The running server's base URL.
 * @returns One result per endpoint.
 */
async function checkApis(baseUrl: string): Promise<PageResult[]> {
  const results: PageResult[] = [];
  for (const check of API_CHECKS) {
    const errors: string[] = [];
    const started = Date.now();
    let ttfbMs: number | null = null;
    try {
      const res = await fetch(`${baseUrl}${check.path}`, {
        // An endpoint should answer directly; following a redirect would parse
        // whatever page it lands on and hide the real status behind a JSON error.
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      ttfbMs = Date.now() - started;
      if (check.staleOk && res.status === 503) {
        const body = (await res.json()) as { database?: unknown };
        if (body.database !== "up") errors.push(`HTTP 503, database ${String(body.database)}`);
      } else if (res.status !== 200) {
        errors.push(`HTTP ${res.status}`);
      } else {
        const body: unknown = await res.json();
        if (check.nonEmptyArray && !(Array.isArray(body) && body.length > 0)) {
          errors.push("expected a non-empty JSON array");
        }
      }
    } catch (err) {
      errors.push(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    results.push({
      path: check.path,
      name: `API ${check.path}`,
      status: errors.length === 0 ? "pass" : "fail",
      ttfbMs,
      fcpMs: null,
      loadMs: null,
      docBytes: null,
      errors,
    });
  }
  return results;
}

/**
 * Parses the CLI arguments: `--skip-build`, and `--port` and `--base-url` in
 * both `--flag=value` and `--flag value` form. An unknown argument is a hard
 * error rather than an ignored one: a misspelt or mis-quoted `--base-url` would
 * otherwise start a local build when a deployment was meant to be read.
 * @returns Parsed flags.
 */
function parseArgs(): { skipBuild: boolean; port: number; baseUrl: string | null } {
  const args = process.argv.slice(2);
  let skipBuild = false;
  let port = 3100;
  let baseUrl: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--skip-build") {
      skipBuild = true;
      continue;
    }
    if (flag !== "--port" && flag !== "--base-url") throw new Error(`Unknown argument: ${arg}`);
    // The value follows "=" or is the next argument.
    const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined || value === "") throw new Error(`${flag} needs a value`);
    if (flag === "--port") {
      // Number() rejects "3001abc", which parseInt would read as 3001.
      port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--port needs a port number, got "${value}"`);
      }
    } else {
      // A bare host would make every readiness probe throw until the wait
      // times out, so require a full http(s) URL up front.
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new Error(`--base-url needs a full URL such as https://host, got "${value}"`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`--base-url needs an http or https URL, got "${value}"`);
      }
      baseUrl = value.replace(/\/$/, "");
    }
  }
  return { skipBuild, port, baseUrl };
}

/**
 * Runs `next build` synchronously, streaming output to the terminal.
 */
function runBuild(): void {
  console.log("\n> Building...\n");
  execSync("npm run build", { stdio: "inherit" });
  console.log("\n> Build complete\n");
}

/**
 * Copies static assets and the public folder into the standalone output. Next.js
 * standalone bundles only server JS, so static chunks and public assets must be
 * copied in by hand before the server can serve them.
 */
function copyStandaloneAssets(): void {
  console.log("  Copying static assets into standalone...");
  fs.cpSync(path.join(".next", "static"), path.join(".next", "standalone", ".next", "static"), {
    recursive: true,
    force: true,
  });
  if (fs.existsSync("public")) {
    fs.cpSync("public", path.join(".next", "standalone", "public"), {
      recursive: true,
      force: true,
    });
  }
  console.log("  Assets copied\n");
}

/**
 * Spawns the standalone production server on the given port.
 * @param port - Port to listen on.
 * @returns The spawned child process.
 */
function startServer(port: number): ChildProcess {
  console.log(`> Starting server on port ${port}...`);
  return spawn("node", [path.join(".next", "standalone", "server.js")], {
    stdio: "pipe",
    shell: false,
    env: { ...process.env, PORT: String(port), HOSTNAME: "127.0.0.1" },
  });
}

/**
 * Polls the server root until it responds or the timeout elapses. The root is
 * the heavy dashboard (seconds of DB aggregation), so each attempt gets a long
 * timeout - a short one would abort before the page ever responds.
 * @param baseUrl - The server's base URL.
 * @param timeoutMs - Maximum total wait time in milliseconds.
 */
async function waitForServer(baseUrl: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl, {
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status < 500) {
        console.log(`> Server ready at ${baseUrl}\n`);
        return;
      }
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`Server did not respond within ${timeoutMs / 1000}s`);
}

/**
 * Visits a page with Puppeteer, collecting timing metrics, console errors,
 * uncaught page errors, and 4xx/5xx responses.
 * @param browser - Puppeteer browser instance.
 * @param baseUrl - Server base URL.
 * @param spec - Page specification.
 * @returns Result for the page.
 */
async function checkPage(browser: Browser, baseUrl: string, spec: PageSpec): Promise<PageResult> {
  const url = `${baseUrl}${spec.path}`;
  const errors: string[] = [];
  /**
   * Whether a message matches one of this page's ignore substrings.
   * @param text - The console message or response URL to test.
   * @returns True when an ignore substring matches.
   */
  const ignored = (text: string): boolean =>
    spec.ignoreErrors?.some((s) => text.includes(s)) ?? false;

  const page = await browser.newPage();
  try {
    // Pages share one browser, and each closes at network idle with the router's link prefetches
    // possibly still in flight. The next page asks for the same prefetch URLs, waits on the cache
    // entries the closed page left locked, and `networkidle2` sits out the 30 s until they abort.
    await page.setCacheEnabled(false);

    // URLs that answered 4xx/5xx, so the console echo of the same failure is
    // dropped instead of double-counted; echoes are resolved after navigation,
    // once every response event is in.
    const failedResponseUrls = new Set<string>();
    const statusEchoes: { text: string; locUrl: string }[] = [];

    page.on("response", (response) => {
      const status = response.status();
      if (status < 400) return;
      const resUrl = response.url();
      failedResponseUrls.add(resUrl);
      // The 404 page is expected to answer 404 for its own document; the status
      // itself is asserted after navigation.
      if (spec.expectStatus === status && response.request().resourceType() === "document") return;
      if (IGNORE_404_URLS.some((s) => resUrl.includes(s))) return;
      if (ignored(resUrl)) return;
      errors.push(`HTTP ${status}: ${resUrl}`);
    });
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const locUrl = msg.location().url ?? "";
      if (ignored(text) || ignored(locUrl)) return;
      if (text.startsWith(STATUS_ECHO_PREFIX)) {
        statusEchoes.push({ text, locUrl });
        return;
      }
      errors.push(locUrl ? `[console] ${text} (${locUrl})` : `[console] ${text}`);
    });
    page.on("pageerror", (err: unknown) => {
      const text = err instanceof Error ? err.message : String(err);
      if (ignored(text)) return;
      errors.push(`[pageerror] ${text}`);
    });

    const docResponse = await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: NAV_TIMEOUT_MS,
    });

    for (const echo of statusEchoes) {
      if (!failedResponseUrls.has(echo.locUrl)) {
        errors.push(
          echo.locUrl ? `[console] ${echo.text} (${echo.locUrl})` : `[console] ${echo.text}`,
        );
      }
    }

    // The 404 page must answer a real 404, not a soft 404 with the right copy.
    const docStatus = docResponse?.status() ?? null;
    if (spec.expectStatus !== undefined && docStatus !== spec.expectStatus) {
      errors.push(`document answered HTTP ${docStatus ?? "none"}, expected ${spec.expectStatus}`);
    }

    // Where the browser ended up: a streamed redirect lands here as a client
    // navigation, which the response status never shows.
    const landed = new URL(page.url());
    const finalPath = `${landed.pathname}${landed.search}`;
    const expectedPath = spec.expectFinalPath ?? spec.path;
    if (finalPath !== expectedPath) errors.push(`landed on ${finalPath}, expected ${expectedPath}`);

    // Rendered text only (no bundles): leaked raw values, required copy, and
    // any section whose heading is all it holds.
    const text = await page.evaluate(() => document.body.innerText);
    for (const bad of [...FORBIDDEN_TEXT, ...(spec.mustNotContain ?? [])]) {
      if (text.includes(bad)) errors.push(`page text contains "${bad}"`);
    }
    for (const needed of spec.mustContain ?? []) {
      if (!text.includes(needed)) errors.push(`page text lacks "${needed}"`);
    }
    const emptySections = await page.evaluate(() =>
      Array.from(document.querySelectorAll("h2"))
        .filter((h) => {
          // A heading labelling a disclosure has its content behind a click, and
          // a collapsed `details` reports no `innerText` past its summary - so
          // read the markup there instead, or every closed section reads empty.
          const summary = h.closest<HTMLElement>("summary");
          if (summary) {
            const details = summary.parentElement;
            return !details || details.textContent?.trim() === h.textContent?.trim();
          }
          // Otherwise the section is the nearest sectioning ancestor, or the
          // parent when the heading sits in none, so a heading wrapped in its own
          // header element still counts the content beside that wrapper.
          const container = h.closest<HTMLElement>("section, article") ?? h.parentElement;
          if (!container) return false;
          return container.innerText.trim() === h.innerText.trim();
        })
        .map((h) => h.innerText.trim()),
    );
    for (const heading of emptySections) errors.push(`section "${heading}" has no content`);

    const timing = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as
        PerformanceNavigationTiming | undefined;
      const fcp = performance
        .getEntriesByType("paint")
        .find((e) => e.name === "first-contentful-paint");
      if (!nav) return { ttfb: null, fcp: null, load: null, bytes: null };
      return {
        ttfb: Math.round(nav.responseStart - nav.requestStart),
        fcp: fcp ? Math.round(fcp.startTime) : null,
        load: Math.round(nav.loadEventEnd - nav.requestStart),
        bytes: nav.decodedBodySize,
      };
    });

    const failed = errors.length > 0 || (timing.load !== null && timing.load > LOAD_FAIL_MS);
    return {
      path: spec.path,
      name: spec.name,
      status: failed ? "fail" : "pass",
      ttfbMs: timing.ttfb,
      fcpMs: timing.fcp,
      loadMs: timing.load,
      docBytes: timing.bytes,
      errors,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      path: spec.path,
      name: spec.name,
      status: "error",
      ttfbMs: null,
      fcpMs: null,
      loadMs: null,
      docBytes: null,
      errors: [`Failed to load page: ${message}`],
    };
  } finally {
    await page.close();
  }
}

/**
 * Formats a millisecond value with a warning marker when it exceeds the threshold.
 * @param ms - Value in milliseconds (or null).
 * @returns Formatted string.
 */
function fmtMs(ms: number | null): string {
  if (ms === null) return "  -  ";
  const s = `${ms}ms`.padStart(7);
  return ms > LOAD_WARN_MS ? `${s} !` : s;
}

/**
 * Formats a document size in kilobytes, with a warning marker past {@link DOC_WARN_BYTES}.
 * @param bytes - Decoded size in bytes (or null).
 * @returns Formatted string.
 */
function fmtKb(bytes: number | null): string {
  if (bytes === null) return "  -  ";
  const s = `${Math.round(bytes / 1000)}KB`.padStart(7);
  return bytes > DOC_WARN_BYTES ? `${s} !` : s;
}

/**
 * Prints a results table to stdout.
 * @param results - Page results to display.
 */
function printTable(results: PageResult[]): void {
  const col1 = Math.max(...results.map((r) => r.name.length), 4) + 2;
  const header =
    "  Status  " +
    "Name".padEnd(col1) +
    " TTFB".padStart(9) +
    "  FCP".padStart(9) +
    "  Load".padStart(9) +
    "  HTML".padStart(9);
  console.log("\n" + header);
  console.log("-".repeat(header.length));
  for (const r of results) {
    const icon = r.status === "pass" ? "ok " : r.status === "fail" ? "FAIL" : " !  ";
    console.log(
      `  ${icon}    ` +
        r.name.padEnd(col1) +
        fmtMs(r.ttfbMs).padStart(9) +
        fmtMs(r.fcpMs).padStart(9) +
        fmtMs(r.loadMs).padStart(9) +
        fmtKb(r.docBytes).padStart(9),
    );
    for (const e of r.errors) console.log(`             > ${e}`);
  }
  console.log("-".repeat(header.length));
}

/* ------------------------------------------------------------------ main */

/**
 * Build (optional), start the standalone server, visit every page, and report.
 * @returns Resolves once the process exit code is set and resources are freed.
 */
async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs();
  } catch (err) {
    // A usage error: the message alone, not a stack trace.
    console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  const { skipBuild, port, baseUrl: liveUrl } = args;
  const baseUrl = liveUrl ?? `http://127.0.0.1:${port}`;
  let server: ChildProcess | null = null;
  let browser: Browser | null = null;
  let exitCode = 0;

  try {
    // --base-url points at a server that is already running (a deployment, or
    // a local `next start`), so nothing is built or started here.
    if (!liveUrl) {
      if (!skipBuild) runBuild();
      copyStandaloneAssets();

      server = startServer(port);
      // Drain both pipes: an unread stdout fills its buffer and stalls the
      // server, and either stream may carry the error behind a failed render.
      for (const stream of [server.stdout, server.stderr]) {
        stream?.on("data", (chunk: Buffer) => {
          const line = chunk.toString().trim();
          if (line) process.stderr.write(`  [server] ${line}\n`);
        });
      }
    }
    await waitForServer(baseUrl);

    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const empty = await archiveIsEmpty(baseUrl);
    // With nothing collected there are no stop or trip links to follow, and every
    // data page shows the same screen, so only the static list and fixed samples run.
    const found = empty
      ? [...discoverPages(), ...DYNAMIC_SAMPLES.filter((s) => !s.pastFirstDay)]
      : [...discoverPages(), ...(await dynamicPages(baseUrl))];
    const pages = empty ? found.map(emptyArchiveSpec) : found;
    if (empty) console.log("Archive is empty: data pages must show the No data yet screen.");
    console.log(`Checking ${pages.length} pages...\n`);

    const results: PageResult[] = [];
    for (const spec of pages) {
      // On the same stream as the server's lines, so a page's read timings (READ_TIMING=1)
      // land under it. A line logs when its read ends, so a background refresh or work
      // kept alive by after() can land under the next page instead.
      process.stderr.write(`  [PAGE] start ${spec.path}\n`);
      const result = await checkPage(browser, baseUrl, spec);
      results.push(result);
      const icon = result.status === "pass" ? "ok" : "x";
      process.stdout.write(`  ${icon} ${spec.path.padEnd(40)} ${result.loadMs ?? "-"}ms load\n`);
    }
    results.push(...(await checkApis(baseUrl)));

    printTable(results);
    const failed = results.filter((r) => r.status !== "pass");
    if (failed.length === 0) {
      console.log(`\n> All ${results.length} checks passed\n`);
    } else {
      console.log(`\n> ${failed.length} check(s) failed\n`);
      exitCode = 1;
    }
  } catch (err) {
    console.error("\nFatal error:", err);
    exitCode = 1;
  } finally {
    await browser?.close();
    if (server?.pid) {
      // On Windows, SIGTERM doesn't reach the child tree; taskkill stops it all so
      // the Prisma DLL is released and the port is freed. execSync runs through
      // cmd.exe, which takes single-slash switches (the double-slash form is a
      // Git Bash convention and fails here with "Invalid argument/option").
      try {
        execSync(`taskkill /F /T /PID ${server.pid}`, { stdio: "ignore" });
      } catch {
        server.kill("SIGTERM");
      }
    }
  }

  process.exit(exitCode);
}

void main();
