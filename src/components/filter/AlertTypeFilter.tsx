"use client";
// src/components/filter/AlertTypeFilter.tsx
// Filter box narrowing the alerts page by kind of alert: cancelled trips,
// closures, detours and so on.

import { UrlRadioFilter, type RadioOption } from "@/components/filter/RadioFilter";
import { ALERT_TYPE_NAME, ALERT_TYPES, type AlertType } from "@/lib/feed/alert-type";
import type { JSX } from "react";

/** The Type filter's choices: "All", then each kind. */
const TYPE_OPTIONS: readonly RadioOption<AlertType | null>[] = [
  { key: null, label: "All" },
  ...ALERT_TYPES.map((key) => ({ key, label: ALERT_TYPE_NAME[key] })),
];

/**
 * A Type filter box whose choices navigate, keeping the other params. A kind no
 * alert in the list has is left out unless it is the active one, and with only
 * one kind present the box is not shown, since "All" would show the same thing.
 * @param props - Component props.
 * @param props.active - The active kind, or null for "All".
 * @param props.basePath - Page path the choices navigate to.
 * @param props.preservedParams - Query params to keep when switching kind.
 * @param props.available - The kinds the current list holds.
 * @returns The filter box, or null when fewer than two kinds are present.
 */
export function AlertTypeFilter({
  active,
  basePath,
  preservedParams,
  available,
}: {
  active: AlertType | null;
  basePath: string;
  preservedParams: Record<string, string>;
  available: Set<string>;
}): JSX.Element | null {
  const offered = TYPE_OPTIONS.filter((t) => !t.key || t.key === active || available.has(t.key));
  if (active === null && offered.length < 3) return null;
  return (
    <UrlRadioFilter
      label="Type"
      param="type"
      options={offered}
      value={active}
      defaultKey={null}
      basePath={basePath}
      preservedParams={preservedParams}
    />
  );
}
