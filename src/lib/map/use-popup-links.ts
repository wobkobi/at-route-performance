"use client";
// src/lib/map/use-popup-links.ts
// Route a map's popup links through the client router, and bring the map back
// to where it was when the reader returns from one with Back.
import { useRouter } from "next/navigation";
import { useCallback, useEffect, type RefObject } from "react";

/** Where a map was looking. */
export interface MapView {
  lat: number;
  lng: number;
  zoom: number;
}

/**
 * Views saved as the reader left a map through a popup link, by the router's
 * bfcacheId for the page they left. That id stays the same when Back or Forward
 * returns to the page and is new when a link or the header opens it afresh, so
 * only a return finds its view, and an entry is never read on a fresh visit. An
 * entry is not removed when read: the map's build can run twice for one return
 * (Strict Mode in dev, or a show after Next kept the page hidden). Module state
 * rather than a ref, since Next may either remount the page or show the hidden
 * one it kept.
 */
const saved = new Map<string, MapView>();

/**
 * Popup links are HTML that Leaflet writes outside React, so a plain click would
 * load the page afresh. A plain click on a same-site link goes through the router
 * instead, after saving the map's view for the reader's return; one with a
 * modifier (new tab, new window) is left to the browser and saves nothing, since
 * this tab stays where it is. Listening in the capture phase keeps it working
 * even if Leaflet stops a click inside a popup from bubbling.
 * @param divRef - The map's container element.
 * @param getView - The map's current view, or null before the map is built.
 * @returns A function that reads the view saved for this page: null unless the
 *   reader has come back to it with Back or Forward after leaving by a popup link.
 */
export function usePopupLinkRouting(
  divRef: RefObject<HTMLDivElement | null>,
  getView: () => MapView | null,
): () => MapView | null {
  const router = useRouter();
  const { bfcacheId } = router;
  useEffect(() => {
    const div = divRef.current;
    if (!div) return;
    /**
     * Save the view and send a plain click on a same-site popup link through the router.
     * @param e - The click.
     */
    const onClick = (e: MouseEvent): void => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target instanceof Element ? e.target.closest("a") : null;
      if (!a || a.target || a.origin !== window.location.origin) return;
      // Leaflet builds its close and zoom buttons as `#` links with a button role.
      // Routing one would add a history entry for every press.
      if (a.getAttribute("role") === "button") return;
      e.preventDefault();
      const view = getView();
      if (view) saved.set(bfcacheId, view);
      router.push(`${a.pathname}${a.search}${a.hash}`);
    };
    div.addEventListener("click", onClick, true);
    return () => div.removeEventListener("click", onClick, true);
  }, [divRef, router, bfcacheId, getView]);

  return useCallback((): MapView | null => saved.get(bfcacheId) ?? null, [bfcacheId]);
}

/**
 * A Leaflet map's view, for {@link usePopupLinkRouting}.
 * @param map - The map, or null before it is built.
 * @param map.getCenter - Its centre.
 * @param map.getZoom - Its zoom.
 * @returns The view, or null.
 */
export function viewOf(
  map: { getCenter(): { lat: number; lng: number }; getZoom(): number } | null | undefined,
): MapView | null {
  if (!map) return null;
  const { lat, lng } = map.getCenter();
  return { lat, lng, zoom: map.getZoom() };
}
