// src/app/fonts.ts
// Local Gotham Narrow font faces exposing the --font-gotham-narrow CSS variable.

import localFont from "next/font/local";

// Both calls below write the one family name "gotham" into their `@font-face`
// rules, so the browser sees Book, Medium and Ultra as weights of a single
// family. Without it each call gets its own name, and bold text set in the
// Book-only family would be synthesised from Book rather than reaching Ultra.
// The name must match the first call's const: Turbopack writes the const's name
// into the CSS variable, not the declared family. Font loader options must be
// literals, so it is written out twice.

/**
 * The body weight, the only face preloaded: nearly every first paint is Book,
 * so it is the one worth a `<link rel="preload">`. The files are woff2 cut to
 * Latin, Latin-1 and Latin Extended-A (macrons for te reo place names) plus
 * general punctuation, with every OpenType feature kept so `tabular-nums` still
 * works; the source OTFs sit beside them for a re-cut.
 */
const gotham = localFont({
  variable: "--font-gotham-narrow",
  display: "swap",
  adjustFontFallback: "Arial",
  fallback: ["Open Sans", "Arial", "ui-sans-serif", "system-ui", "sans-serif"],
  declarations: [{ prop: "font-family", value: "gotham" }],
  src: [
    {
      path: "../../public/source/fonts/gotham-narrow/gotham-narrow-book.woff2",
      weight: "400",
      style: "normal",
    },
  ],
});

/**
 * The heavier faces, fetched only once text set in them is on screen. There is
 * no 600 or 700 face, so `font-semibold` and `font-bold` resolve to Ultra (900)
 * by the CSS font-matching rules.
 */
const gothamHeavy = localFont({
  variable: "--font-gotham-narrow-heavy",
  display: "swap",
  preload: false,
  adjustFontFallback: false,
  declarations: [{ prop: "font-family", value: "gotham" }],
  src: [
    {
      path: "../../public/source/fonts/gotham-narrow/gotham-narrow-medium.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "../../public/source/fonts/gotham-narrow/gotham-narrow-ultra.woff2",
      weight: "900",
      style: "normal",
    },
  ],
});

/**
 * Gotham Narrow with sensible fallbacks. `variable` carries both calls' classes,
 * so the root layout applying it pulls in every face's `@font-face` rule.
 * Exposes CSS var: --font-gotham-narrow
 */
export const gothamNarrow = { variable: `${gotham.variable} ${gothamHeavy.variable}` } as const;
