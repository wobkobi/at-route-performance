// src/lib/map/stop-map-vehicles.ts
// The stop map's live vehicles: how each is drawn, and moving them between polls.

import { glyphFor } from "@/components/ModeIcon";
import type { MapState, ShownVehicle, VehicleLabels, VehicleTier } from "@/lib/map/stop-map-state";
import { bandTextColours } from "@/lib/map/style";
import {
  DOT_ICON_ZOOM,
  ICON_ZOOM,
  vehicleDotIcon,
  vehicleIcon,
  vehiclePopupHtml,
} from "@/lib/map/vehicle-marker";
import { routeSlug } from "@/lib/route/slug";
import { vehicleName } from "@/lib/vehicle/detail";
import { vehicleStatus } from "@/lib/vehicle/status";
import type * as Leaflet from "leaflet";

/** How long a vehicle takes to glide from its last polled position to its new one. */
const GLIDE_MS = 1000;

/** Options for a vehicle's floating delay label. */
const VEHICLE_TOOLTIP: Leaflet.TooltipOptions = {
  permanent: true,
  direction: "right",
  offset: [4, 0],
  className: "bus-delay-label",
};

/**
 * The tooltip options for a vehicle label shown the given way.
 * @param labels - Pinned or on demand.
 * @returns The options.
 */
function vehicleTooltip(labels: VehicleLabels): Leaflet.TooltipOptions {
  return labels === "always" ? VEHICLE_TOOLTIP : { ...VEHICLE_TOOLTIP, permanent: false };
}

/**
 * How vehicles are drawn at a zoom. A single route's map always has room for the
 * full marker; a stop's page can carry dozens of routes, so it steps down to dots
 * as the live map does.
 * @param zoom - The map's zoom.
 * @param many - Whether the map shows many routes' vehicles.
 * @returns The tier.
 */
export function vehicleTier(zoom: number, many: boolean): VehicleTier {
  if (!many || zoom >= ICON_ZOOM) return "marker";
  return zoom >= DOT_ICON_ZOOM ? "glyphDot" : "dot";
}

/**
 * Let a marker and its label slide to the next position rather than jump. The
 * transition is switched on only for the length of one glide: left on, it would
 * also drag the marker behind every zoom, when Leaflet repositions it.
 * @param marker - The vehicle marker about to move.
 */
function glide(marker: Leaflet.Marker): void {
  const els = [marker.getElement(), marker.getTooltip()?.getElement()].filter(
    (el): el is HTMLElement => el != null,
  );
  for (const el of els) el.classList.add("vehicle-gliding");
  setTimeout(() => {
    for (const el of els) el.classList.remove("vehicle-gliding");
  }, GLIDE_MS);
}

/**
 * Bring the vehicle markers in line with one poll, keyed by vehicle id. A vehicle
 * already on the map keeps its marker and glides to its new position, so an open
 * popup, a hover and keyboard focus all survive the poll; its icon, label and
 * popup change only where the poll changed them. A vehicle missing from the poll
 * is removed, and a new one is added.
 * @param state - The map state holding the vehicle layer and markers.
 * @param vehicles - The vehicles to show, already filtered to this map.
 * @param focusId - The vehicle the page is about, drawn with a halo; undefined for none.
 * @param labels - Whether each delay label is pinned or shown only on hover, focus or tap.
 * @param tier - How the vehicles are drawn at this zoom.
 */
export function syncVehicles(
  state: MapState,
  vehicles: readonly ShownVehicle[],
  focusId: string | undefined,
  labels: VehicleLabels,
  tier: VehicleTier,
): void {
  const { L, colours } = state;
  const tooltip = vehicleTooltip(labels);
  const seen = new Set<string>();
  for (const veh of vehicles) {
    seen.add(veh.vehicleId);
    // One verdict for the ring, the label and the popup, on the same mode-aware
    // window as every figure on the page.
    const status = vehicleStatus(veh.delaySec, veh.mode);
    const { label: glyphLabel } = glyphFor(veh.mode, veh.school);
    const glyph = state.glyphs.get(glyphLabel) ?? null;
    const bearing = veh.bearing == null ? null : Math.round(veh.bearing);
    const focus = veh.vehicleId === focusId;
    const iconKey = `${tier}|${status.band}|${glyphLabel}|${bearing}|${focus}`;
    /**
     * The marker's icon, built only for a new marker or a changed key.
     * @returns The icon.
     */
    const icon = (): Leaflet.DivIcon =>
      tier === "marker"
        ? vehicleIcon(L, {
            ring: colours[status.band],
            glyph,
            bearing,
            focus,
          })
        : vehicleDotIcon(L, {
            // The dark early green, as on the live map: white reads on it.
            fill: status.band === "early" ? bandTextColours().early : colours[status.band],
            glyph: tier === "glyphDot" ? glyph : null,
            glyphFill: "#fff",
            size: tier === "glyphDot" ? 26 : 12,
          });
    const slug = routeSlug(veh.routeId);
    const popup = vehiclePopupHtml({
      slug,
      routeId: veh.routeId,
      vehicleId: veh.vehicleId,
      label: veh.label,
      cars: veh.cars,
      tripId: veh.tripId,
      detail: status.detail,
      operator: veh.operator,
    });
    // Leaflet makes each marker a focusable button, and the icon's svg is hidden
    // from assistive tech, so the name has to be set on the element itself.
    const name = [
      `${glyphLabel} on route ${slug}`,
      vehicleName(veh.label, veh.vehicleId),
      veh.cars ? `${veh.cars} cars` : null,
      status.detail,
    ]
      .filter(Boolean)
      .join(", ");

    const entry = state.vehicles.get(veh.vehicleId);
    if (!entry) {
      // Vehicles and route arrows share the marker pane, where Leaflet stacks by
      // latitude; the offset keeps every vehicle above every arrow.
      const marker = L.marker([veh.lat, veh.lon], { icon: icon(), zIndexOffset: 1000 });
      if (status.label) marker.bindTooltip(status.label, tooltip);
      marker.bindPopup(popup);
      marker.addTo(state.vehicleLayer);
      marker.getElement()?.setAttribute("aria-label", name);
      state.vehicles.set(veh.vehicleId, { marker, iconKey, label: status.label });
      continue;
    }

    const { marker } = entry;
    const prev = marker.getLatLng();
    if (prev.lat !== veh.lat || prev.lng !== veh.lon) {
      glide(marker);
      marker.setLatLng([veh.lat, veh.lon]);
    }
    // A divIcon reuses its element when replaced, so focus stays on the marker.
    if (entry.iconKey !== iconKey) {
      marker.setIcon(icon());
      entry.iconKey = iconKey;
    }
    if (entry.label !== status.label) {
      if (status.label == null) marker.unbindTooltip();
      else if (entry.label == null) marker.bindTooltip(status.label, tooltip);
      else marker.setTooltipContent(status.label);
      entry.label = status.label;
    }
    marker.setPopupContent(popup);
    marker.getElement()?.setAttribute("aria-label", name);
  }
  for (const [id, entry] of state.vehicles) {
    if (seen.has(id)) continue;
    state.vehicleLayer.removeLayer(entry.marker);
    state.vehicles.delete(id);
  }
}

/**
 * Remove every live vehicle marker, when polling stops.
 * @param state - The map state holding the vehicle layer and markers.
 */
export function clearVehicles(state: MapState): void {
  state.vehicleLayer.clearLayers();
  state.vehicles.clear();
}
