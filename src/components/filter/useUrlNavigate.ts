"use client";
// Navigation for filters whose choice lives in the URL, wrapped in a transition
// so the filter can show it is loading while the server re-renders the page.

import { useRouter } from "next/navigation";
import { useTransition } from "react";

/**
 * A `router.push` that keeps the scroll position and reports when the page it
 * asked for is still on its way. Optimistic state set inside the same
 * transition holds until the new page lands.
 * @returns `pending` while a push is loading, and `push` to start one, with an
 *   optional callback run inside the transition (for `useOptimistic` setters).
 */
export function useUrlNavigate(): {
  pending: boolean;
  push: (href: string, during?: () => void) => void;
} {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  /**
   * Navigate inside a transition.
   * @param href - Where to go.
   * @param during - Run first in the same transition, for an optimistic update.
   */
  const push = (href: string, during?: () => void): void => {
    startTransition(() => {
      during?.();
      router.push(href, { scroll: false });
    });
  };
  return { pending, push };
}
