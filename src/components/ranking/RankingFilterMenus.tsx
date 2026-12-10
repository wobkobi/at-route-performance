"use client";
// src/components/ranking/RankingFilterMenus.tsx
// The home page's narrowing filters: a start and a finish time, day type on a
// week or month, and area. Each choice navigates, keeping every other param, so
// the server re-ranks under it.

import { choiceSummary, FilterMenu, FilterOption } from "@/components/filter/FilterMenu";
import { HourRangeFilter } from "@/components/filter/HourRangeFilter";
import { useUrlNavigate } from "@/components/filter/useUrlNavigate";
import { labelOf, labelsOf } from "@/lib/collections";
import { AREAS, type AreaKey } from "@/lib/geo/areas";
import { AREA_PARAM } from "@/lib/ranking-filters";
import { DAY_TYPE_PARAM, DAY_TYPES, type DayType } from "@/lib/time/day-type";
import { hourRangeParam, HOURS_PARAM, type HourRange } from "@/lib/time/time-of-day";
import { buildHref } from "@/lib/utils";
import { useId, useOptimistic, type JSX } from "react";

/**
 * The time, day and area filter boxes; the time box is the shared
 * {@link HourRangeFilter}.
 * @param props - Component props.
 * @param props.basePath - Page path the choices navigate to.
 * @param props.preservedParams - Every other param the page carries; the three
 *   filter params are set here.
 * @param props.hours - The active part of the day, or null for all of it.
 * @param props.days - The active day type, or null for every day.
 * @param props.areas - The chosen areas, empty for anywhere.
 * @param props.showDays - Whether to offer the day type (a week or month).
 * @param props.nowHour - The Auckland hour now when the window is the day still
 *   under way, or null for a finished day, a week or a month.
 * @returns The controls.
 */
export function RankingFilterMenus({
  basePath,
  preservedParams,
  hours: hoursProp,
  days: daysProp,
  areas: areasProp,
  showDays,
  nowHour,
}: {
  basePath: string;
  preservedParams: Record<string, string>;
  hours: HourRange | null;
  days: DayType | null;
  areas: readonly AreaKey[];
  showDays: boolean;
  nowHour: number | null;
}): JSX.Element {
  // One navigation each, so only the box that changed pulses.
  const hoursNav = useUrlNavigate();
  const daysNav = useUrlNavigate();
  const areasNav = useUrlNavigate();
  // Days and areas tick at once; the box pulses until the re-ranked page lands.
  // Held here rather than in the Time box, so a Days or Area change made while
  // a time pick loads builds on that pick instead of dropping it.
  const [hours, setHours] = useOptimistic(hoursProp);
  const [days, setDays] = useOptimistic(daysProp);
  const [areas, setAreas] = useOptimistic(areasProp);
  const daysName = useId();
  // Every filter param as it stands, so a change to one keeps the others.
  const current: Record<string, string | undefined> = {
    ...preservedParams,
    [HOURS_PARAM]: hourRangeParam(hours),
    [DAY_TYPE_PARAM]: days ?? undefined,
    [AREA_PARAM]: areas.length > 0 ? areas.join(",") : undefined,
  };

  /**
   * Navigate with some filter params changed and the rest kept.
   * @param nav - The filter's own navigation.
   * @param params - The params to set; undefined clears one.
   * @param during - Optimistic update to show while the page loads.
   */
  const go = (
    nav: ReturnType<typeof useUrlNavigate>,
    params: Record<string, string | undefined>,
    during: () => void,
  ): void => {
    nav.push(buildHref(basePath, { ...current, ...params }), during);
  };

  /**
   * Set the day type.
   * @param next - The day type, or null for every day.
   */
  const chooseDays = (next: DayType | null): void => {
    go(daysNav, { [DAY_TYPE_PARAM]: next ?? undefined }, () => setDays(next));
  };

  /**
   * Set the areas.
   * @param next - The areas, in display order; empty for anywhere.
   */
  const chooseAreas = (next: readonly AreaKey[]): void => {
    go(areasNav, { [AREA_PARAM]: next.length > 0 ? next.join(",") : undefined }, () =>
      setAreas(next),
    );
  };

  /**
   * Add or remove one area, keeping the list in display order.
   * @param key - The area.
   */
  const toggleArea = (key: AreaKey): void => {
    const next = areas.includes(key)
      ? areas.filter((a) => a !== key)
      : AREAS.map((a) => a.key).filter((a) => a === key || areas.includes(a));
    chooseAreas(next);
  };

  return (
    <>
      <HourRangeFilter
        basePath={basePath}
        params={current}
        hours={hours}
        nowHour={nowHour}
        pending={hoursNav.pending}
        onHours={(next) =>
          go(hoursNav, { [HOURS_PARAM]: hourRangeParam(next) }, () => setHours(next))
        }
      />

      {showDays && (
        <FilterMenu
          label="Days"
          summary={labelOf(DAY_TYPES, days) ?? null}
          onReset={() => chooseDays(null)}
          pending={daysNav.pending}
        >
          <FilterOption
            type="radio"
            name={daysName}
            checked={days === null}
            onChange={() => chooseDays(null)}
          >
            Every day
          </FilterOption>
          {DAY_TYPES.map((d) => (
            <FilterOption
              key={d.key}
              type="radio"
              name={daysName}
              checked={days === d.key}
              onChange={() => chooseDays(d.key)}
            >
              {d.label}
            </FilterOption>
          ))}
        </FilterMenu>
      )}

      <FilterMenu
        label="Area"
        summary={choiceSummary(labelsOf(AREAS, areas))}
        onReset={() => chooseAreas([])}
        pending={areasNav.pending}
      >
        {AREAS.map((a) => (
          <FilterOption
            key={a.key}
            type="checkbox"
            checked={areas.includes(a.key)}
            onChange={() => toggleArea(a.key)}
          >
            {a.label}
          </FilterOption>
        ))}
      </FilterMenu>
    </>
  );
}
