// Search over service alerts, free of server imports so the alerts page's
// suggestion box can run the same matching in the browser.

/** Most suggestions the alerts search box offers, so the list never scrolls. */
export const ALERT_SUGGESTION_LIMIT = 8;

/** A route or stop the alerts search can suggest, with how many alerts it is on. */
export interface AlertSuggestion {
  kind: "route" | "stop";
  /** The route code or stop name, as it goes in the search box. */
  text: string;
  /** Alerts in the list that name it. */
  count: number;
}

/**
 * Split text into folded words: accents off, lower case, hyphens and
 * apostrophes dropped inside a word ("S-C" > "sc", "Tarlton's" > "tarltons"),
 * and anything else that is not a letter or digit a break between words.
 * @param s - The text.
 * @returns The words, in order.
 */
export function searchWords(s: string): string[] {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[-'’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Fold a query or code the way {@link searchWords} folds text, with the words
 * run together: "O-W" > "ow", "Kelly Tarlton's" > "kellytarltons".
 * @param s - The text.
 * @returns The folded text.
 */
export function foldQuery(s: string): string {
  return searchWords(s).join("");
}

/**
 * Whether a query reads as a route or stop code rather than words: one token
 * holding a digit ("25B", "7320"), or short pieces joined by hyphens ("O-W",
 * "S-C"). Such a query has to match a whole code, since a short code like "ow"
 * sits inside many words. "Helvetia-Road" has long pieces, so it stays words.
 * @param q - The raw search text.
 * @returns True for a code.
 */
export function isCodeQuery(q: string): boolean {
  const t = q.trim();
  if (t === "" || /\s/.test(t)) return false;
  if (/\d/.test(t)) return true;
  const parts = t.split("-");
  return parts.length > 1 && parts.every((p) => p.length <= 3);
}

/**
 * Whether folded words match a query starting at the beginning of one word.
 * The query may run on across the words after it, so "city link" finds
 * "CityLink" and "kelly tarltons" finds "Kelly Tarlton's", but it never starts
 * partway through a word, so "ow" does not find "following".
 * @param words - The text's words, from {@link searchWords}.
 * @param query - The query, folded by {@link foldQuery}.
 * @param whole - Also require the match to end where a word ends, for a code:
 *   "7320" finds "Stop 7320" and "K-Rd" finds "K Rd", but "OUT" does not find
 *   "outbound".
 * @returns True on a match.
 */
export function wordsMatch(words: readonly string[], query: string, whole = false): boolean {
  const joined = words.join("");
  // Where each word ends in the joined text, for the whole-word check.
  const ends = new Set<number>();
  let at = 0;
  for (const w of words) {
    at += w.length;
    ends.add(at);
  }
  at = 0;
  for (const w of words) {
    if (joined.startsWith(query, at) && (!whole || ends.has(at + query.length))) return true;
    at += w.length;
  }
  return false;
}

/**
 * The suggestions that fit what is typed. Routes come before stops; within
 * each, an exact match first, then one that starts with the text, then (stops
 * only) one that matches at the start of a later word, and more alerts before
 * fewer. Nothing is offered for a blank box.
 * @param candidates - Every route and stop on the alerts in view.
 * @param q - The search text.
 * @param limit - Most suggestions to return.
 * @returns Up to `limit` suggestions.
 */
export function matchAlertSuggestions(
  candidates: readonly AlertSuggestion[],
  q: string,
  limit: number = ALERT_SUGGESTION_LIMIT,
): AlertSuggestion[] {
  const query = foldQuery(q);
  if (!query) return [];
  /**
   * A candidate's match tier, lower first, or -1 for no match.
   * @param c - The candidate.
   * @returns The tier.
   */
  const tier = (c: AlertSuggestion): number => {
    const folded = foldQuery(c.text);
    if (folded === query) return 0;
    if (folded.startsWith(query)) return 1;
    if (c.kind === "stop" && wordsMatch(searchWords(c.text), query)) return 2;
    return -1;
  };
  return candidates
    .map((c) => ({ c, t: tier(c) }))
    .filter(({ t }) => t >= 0)
    .sort(
      (a, b) =>
        Number(a.c.kind === "stop") - Number(b.c.kind === "stop") ||
        a.t - b.t ||
        b.c.count - a.c.count,
    )
    .slice(0, limit)
    .map(({ c }) => c);
}
