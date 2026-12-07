"use client";
// src/components/date/StepPending.tsx
// Pending hint for a stepper chevron whose destination is still on its way.

import { useLinkStatus } from "next/link";
import type { JSX, ReactNode } from "react";

/**
 * Wrap a stepper link's chevron so it pulses while the click waits on the
 * server, since the old page stays on screen until the new one is ready. The
 * pulse starts after a short delay (the `step-pending` class) so quick steps
 * never flash it. Must sit inside the `<Link>` it reports on.
 * @param props - Component props.
 * @param props.children - The chevron glyph.
 * @returns The glyph, pulsing while its link's navigation is pending.
 */
export function StepPending({ children }: { children: ReactNode }): JSX.Element {
  const { pending } = useLinkStatus();
  return (
    <span aria-hidden className={pending ? "step-pending inline-flex" : "inline-flex"}>
      {children}
    </span>
  );
}
