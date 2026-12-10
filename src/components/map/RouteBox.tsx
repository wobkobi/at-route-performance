"use client";

import { SuggestBox } from "@/components/ui/SuggestBox";
import { matchRouteOptions, type RouteOption } from "@/lib/map/route-match";
import type { JSX } from "react";

/**
 * The live map's route box: a {@link SuggestBox} whose matching routes, ranked
 * through {@link matchRouteOptions}, drop below it as the reader types.
 * @param props - Component props.
 * @param props.id - The input's id, for its label.
 * @param props.value - The box's text.
 * @param props.onChange - Called with the new text, typed or picked.
 * @param props.options - The routes on offer.
 * @returns The box and its list.
 */
export function RouteBox({
  id,
  value,
  onChange,
  options,
}: {
  id: string;
  value: string;
  onChange: (text: string) => void;
  options: readonly RouteOption[];
}): JSX.Element {
  return (
    <SuggestBox
      id={id}
      value={value}
      onChange={onChange}
      suggestions={matchRouteOptions(options, value).map((o) => ({
        value: o.slug,
        primary: o.slug,
        secondary: o.label,
      }))}
      listLabel="Matching routes"
      placeholder="All routes"
      maxLength={10}
      className="w-32 px-2"
      // Above Leaflet's panes and controls, which reach z-index 1000.
      listClassName="z-1100"
    />
  );
}
