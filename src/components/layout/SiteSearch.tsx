"use client";
// The site-wide "Find a route or stop" box, on the home page and behind the
// header's Search button. Routes match against every route AT publishes (the
// /api/routes directory, fetched once on first use), so a route with no data in
// any window is still found; stops are looked up through /api/stops as you
// type. Without script the box is a GET form onto the Routes page's search.

import { ChevronRight, SearchIcon } from "@/components/icons";
import { ModeIcon } from "@/components/ModeIcon";
import { PopoverPanel, usePopover } from "@/components/ui/Popover";
import { cn } from "@/lib/cn";
import {
  directoryCandidate,
  matchRoutes,
  stopCandidate,
  type CompareCandidate,
} from "@/lib/compare";
import type { StopMatch } from "@/lib/data";
import { routeHref, stopHref } from "@/lib/page/hrefs";
import { carriedParams } from "@/lib/page/site-nav";
import type { RouteDisplay } from "@/lib/route/slug";
import { buildHref } from "@/lib/utils";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from "react";

/** Most routes listed for one search. */
const ROUTE_LIMIT = 6;

/** Most stops listed for one search. */
const STOP_LIMIT = 6;

/** Wait after the last keystroke before a stop lookup, so a word is one request. */
const STOP_DEBOUNCE_MS = 200;

/** A stop search starts from two characters, as /api/stops requires. */
const MIN_STOP_QUERY = 2;

/**
 * The route directory, fetched once per page load and shared by every box on
 * the page. A failed read is dropped so the next keystroke tries again.
 */
let directory: Promise<CompareCandidate[]> | null = null;

/**
 * Every published route as a search candidate, from /api/routes.
 * @returns The candidates, in the directory's order.
 */
function loadDirectory(): Promise<CompareCandidate[]> {
  directory ??= fetch("/api/routes")
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((rows: RouteDisplay[]) => rows.map(directoryCandidate))
    .catch((err: unknown) => {
      directory = null;
      throw err;
    });
  return directory;
}

/** The last stop lookup: the text it was for and what came back. */
interface StopResult {
  q: string;
  items: CompareCandidate[];
  /** The lookup did not answer, so an empty list is not "no match". */
  failed: boolean;
}

/** Props for {@link SiteSearch}. */
export interface SiteSearchProps {
  /** Focus the box once it mounts, as the header panel does when it opens. */
  autoFocus?: boolean;
  /** Called when a match is followed, so a panel holding the box can close. */
  onNavigate?: () => void;
  /** `hero` for the home page's larger box; `compact` in the header panel. */
  size?: "hero" | "compact";
  /** Layout classes for the wrapper. */
  className?: string;
}

/**
 * The search box and its live list of route and stop matches.
 * @param props - Component props.
 * @returns The search.
 */
export function SiteSearch(props: SiteSearchProps): JSX.Element {
  // Reading the query suspends a statically rendered page (the 404); until it
  // resolves, the box runs with no params, so its links carry no period or mode.
  return (
    <Suspense fallback={<SiteSearchBody {...props} params={new URLSearchParams()} />}>
      <SiteSearchWithParams {...props} />
    </Suspense>
  );
}

/**
 * The search reading the live query params.
 * @param props - Component props.
 * @returns The search.
 */
function SiteSearchWithParams(props: SiteSearchProps): JSX.Element {
  const searchParams = useSearchParams();
  return <SiteSearchBody {...props} params={new URLSearchParams(searchParams.toString())} />;
}

/**
 * The search box and its matches, linking with the given query params.
 * @param props - Component props.
 * @param props.autoFocus - Focus the box on mount.
 * @param props.onNavigate - Called when a match is followed.
 * @param props.size - Box size.
 * @param props.className - Wrapper classes.
 * @param props.params - The current URL's query params, whose period, mode and day the links keep.
 * @returns The search.
 */
function SiteSearchBody({
  autoFocus = false,
  onNavigate,
  size = "compact",
  className,
  params,
}: SiteSearchProps & { params: URLSearchParams }): JSX.Element {
  const router = useRouter();
  const id = useId();
  const [text, setText] = useState("");
  const [routes, setRoutes] = useState<CompareCandidate[] | null>(null);
  const [routesFailed, setRoutesFailed] = useState(false);
  const [stops, setStops] = useState<StopResult>({ q: "", items: [], failed: false });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const want = text.trim();

  // A frame late, so the focus lands after a popover has focused its own panel.
  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  // The directory loads on the first keystroke rather than with the page, so
  // a visit that never searches never pays for it.
  useEffect(() => {
    if (!want || routes) return;
    let dead = false;
    loadDirectory().then(
      (all) => {
        if (!dead) {
          setRoutes(all);
          setRoutesFailed(false);
        }
      },
      (err: unknown) => {
        console.warn("[SEARCH] route directory failed", err);
        if (!dead) setRoutesFailed(true);
      },
    );
    return () => {
      dead = true;
    };
  }, [want, routes]);

  // Stop lookups: debounced, and the one in flight is dropped on the next key.
  useEffect(() => {
    if (want.length < MIN_STOP_QUERY || want === stops.q) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      fetch(buildHref("/api/stops", { q: want, limit: String(STOP_LIMIT) }), {
        signal: ctl.signal,
      })
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
        .then((body: { stops: StopMatch[] }) =>
          setStops({ q: want, items: body.stops.map(stopCandidate), failed: false }),
        )
        .catch((err: unknown) => {
          if (!ctl.signal.aborted) {
            console.warn("[SEARCH] stop search failed", err);
            setStops({ q: want, items: [], failed: true });
          }
        });
    }, STOP_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [want, stops.q]);

  const typed = want.length > 0;
  const routeMatches = typed && routes ? matchRoutes(routes, want, [], ROUTE_LIMIT) : [];
  const routesPending = typed && routes === null && !routesFailed;
  const stopsActive = want.length >= MIN_STOP_QUERY;
  const stopsPending = stopsActive && stops.q !== want;
  // While a lookup runs, the last list stays up rather than flashing empty.
  const stopMatches = stopsActive ? stops.items.slice(0, STOP_LIMIT) : [];
  const pending = routesPending || stopsPending;
  const total = routeMatches.length + stopMatches.length;

  /**
   * The links in the list, in order, for arrow-key moves and Enter.
   * @returns The links.
   */
  const links = (): HTMLAnchorElement[] => [
    ...(listRef.current?.querySelectorAll<HTMLAnchorElement>("a") ?? []),
  ];

  /**
   * Enter opens the first match; with none, the form falls through to the
   * Routes page's own search.
   * @param e - The submit event.
   */
  const onSubmit = (e: FormEvent<HTMLFormElement>): void => {
    const first = links()[0];
    if (!first) return;
    e.preventDefault();
    onNavigate?.();
    router.push(first.getAttribute("href") ?? "/routes");
  };

  /**
   * Down from the box moves into the list.
   * @param e - The key event.
   */
  const onInputKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key !== "ArrowDown") return;
    const first = links()[0];
    if (!first) return;
    e.preventDefault();
    first.focus();
  };

  /**
   * Up and down move through the list; up from the first goes back to the box.
   * @param e - The key event.
   */
  const onListKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const all = links();
    const at = all.indexOf(document.activeElement as HTMLAnchorElement);
    if (at < 0) return;
    e.preventDefault();
    if (e.key === "ArrowDown") all[at + 1]?.focus();
    else if (at === 0) inputRef.current?.focus();
    else all[at - 1]?.focus();
  };

  // Routes keep the period and mode; a stop page reads only the day.
  const carried = carriedParams(params);
  const stopQuery = { day: carried.day };

  let note: ReactNode = null;
  if (typed && total === 0 && !pending) {
    note =
      routesFailed || stops.failed
        ? "The search did not answer. Press Enter to search the Routes page instead."
        : `Nothing matches “${want}”. Try a route number, or a stop's name or the number on its pole.`;
  }

  return (
    <div className={cn("space-y-2", className)}>
      <form action="/routes" role="search" onSubmit={onSubmit} className="flex gap-2">
        <label htmlFor={`${id}-q`} className="sr-only">
          Find a route or stop
        </label>
        <div className="relative min-w-0 flex-1">
          <SearchIcon
            className={cn(
              "pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-at-muted",
              size === "hero" ? "size-5" : "size-4",
            )}
          />
          <input
            ref={inputRef}
            id={`${id}-q`}
            type="search"
            name="q"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onInputKey}
            autoComplete="off"
            enterKeyHint="go"
            // Short enough to show whole beside Find on a 360px phone.
            placeholder="Route, line or stop"
            aria-describedby={`${id}-hint`}
            className={cn("at-field w-full", size === "hero" ? "h-12 pl-10 text-base" : "pl-9")}
          />
        </div>
        <button type="submit" className={cn("at-btn at-btn-primary", size === "hero" && "h-12")}>
          Find
        </button>
      </form>
      <p id={`${id}-hint`} className="sr-only">
        Matches list below as you type. Press the down arrow to move into them.
      </p>
      <p role="status" className="sr-only">
        {typed && !pending ? `${total} ${total === 1 ? "match" : "matches"}` : ""}
      </p>

      {note && <p className="text-sm text-at-muted">{note}</p>}
      {total > 0 && (
        <div
          ref={listRef}
          onKeyDown={onListKey}
          aria-busy={pending}
          className="max-h-[60vh] space-y-2 overflow-y-auto"
        >
          {routeMatches.length > 0 && (
            <ResultGroup label="Routes">
              {routeMatches.map((c) => (
                <ResultLink key={c.id} href={routeHref(c.id, carried)} onClick={onNavigate}>
                  {c.route && (
                    <ModeIcon
                      mode={c.route.mode}
                      shortName={c.route.shortName}
                      longName={c.route.longName}
                      colour={c.route.colour}
                      className="h-4 w-4 shrink-0"
                    />
                  )}
                  <span className="shrink-0 font-semibold">{c.name}</span>
                  {c.detail && c.detail !== c.name && (
                    <span className="min-w-0 truncate text-at-muted">{c.detail}</span>
                  )}
                </ResultLink>
              ))}
            </ResultGroup>
          )}
          {stopMatches.length > 0 && (
            <ResultGroup label="Stops">
              {stopMatches.map((c) => (
                <ResultLink key={c.id} href={stopHref(c.id, stopQuery)} onClick={onNavigate}>
                  <span className="min-w-0 truncate font-semibold">{c.name}</span>
                  {c.detail && <span className="shrink-0 text-at-muted">{c.detail}</span>}
                </ResultLink>
              ))}
            </ResultGroup>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One kind of match under its small heading.
 * @param props - Component props.
 * @param props.label - The heading.
 * @param props.children - The rows.
 * @returns The group.
 */
function ResultGroup({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  const id = useId();
  return (
    <div>
      <p id={id} className="at-eyebrow text-at-muted">
        {label}
      </p>
      <ul aria-labelledby={id} className="striped mt-1 divide-y divide-at-border">
        {children}
      </ul>
    </div>
  );
}

/**
 * One match: a full-width link with a chevron.
 * @param props - Component props.
 * @param props.href - Where it goes.
 * @param props.onClick - Called as it is followed.
 * @param props.children - The label.
 * @returns The row.
 */
function ResultLink({
  href,
  onClick,
  children,
}: {
  href: string;
  onClick?: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <li>
      <Link
        href={href}
        prefetch={false}
        onClick={onClick}
        className="flex tap-h items-center gap-1.5 px-1 py-2 text-sm hover:text-at-shore focus-visible:text-at-shore"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">{children}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-at-muted" />
      </Link>
    </li>
  );
}

/**
 * The header's Search button and the panel it opens, holding {@link SiteSearch}.
 * The panel drops under the button from `sm` up; on a phone it sits across the
 * top of the screen, clear of the on-screen keyboard.
 * @returns The button and panel.
 */
export function SiteSearchButton(): JSX.Element {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popover = usePopover(buttonRef);
  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={popover.toggle}
        onKeyDown={popover.onKeyDown}
        aria-expanded={popover.open}
        aria-controls={popover.panelId}
        aria-haspopup="dialog"
        className={cn(
          "inline-flex tap-h shrink-0 items-center justify-center gap-1.5 px-2 py-1 text-xs font-semibold transition-colors max-sm:tap-w sm:px-3 sm:text-sm",
          popover.open ? "bg-at-shore text-white" : "text-at-ink hover:bg-at-shore-pale",
        )}
      >
        <SearchIcon className="size-4" />
        {/* Icon only on phones, so it fits at the end of the logo row. */}
        <span className="max-sm:sr-only">Search</span>
      </button>
      <PopoverPanel
        popover={popover}
        role="dialog"
        label="Find a route or stop"
        align="end"
        className="p-3 max-sm:top-3 max-sm:bottom-auto sm:w-96"
      >
        <SiteSearch autoFocus onNavigate={popover.hide} />
      </PopoverPanel>
    </div>
  );
}
