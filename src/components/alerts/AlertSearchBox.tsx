"use client";

import { SuggestBox } from "@/components/ui/SuggestBox";
import { matchAlertSuggestions, type AlertSuggestion } from "@/lib/feed/alert-search";
import { useRef, useState, type JSX } from "react";
import { flushSync } from "react-dom";

/**
 * The alerts page's search form, whose box suggests the routes and stops on
 * the alerts in view as the reader types. Picking one runs the search with it.
 * The form is a plain GET, so the search still works before the script loads.
 * @param props - Component props.
 * @param props.action - The page the form submits to.
 * @param props.q - The search as it stands.
 * @param props.hidden - The other params to keep (tab, mode, kind).
 * @param props.candidates - Every route and stop on the alerts in view.
 * @returns The form.
 */
export function AlertSearchBox({
  action,
  q,
  hidden,
  candidates,
}: {
  action: string;
  q: string;
  hidden: Record<string, string>;
  candidates: readonly AlertSuggestion[];
}): JSX.Element {
  const formRef = useRef<HTMLFormElement>(null);
  const [text, setText] = useState(q);
  const suggestions = matchAlertSuggestions(candidates, text).map((s) => ({
    value: s.text,
    primary: s.text,
    secondary: `${s.count} ${s.count === 1 ? "alert" : "alerts"}`,
  }));

  /**
   * Run the search with a picked suggestion. The box's state is flushed first
   * so the form submits the picked text, not what was typed.
   * @param picked - The suggestion's text.
   */
  const submitPicked = (picked: string): void => {
    flushSync(() => setText(picked));
    formRef.current?.requestSubmit();
  };

  return (
    <form ref={formRef} action={action} className="flex flex-wrap gap-2">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <div className="min-w-0 flex-1">
        <SuggestBox
          name="q"
          value={text}
          onChange={setText}
          onPick={submitPicked}
          suggestions={suggestions}
          listLabel="Matching routes and stops"
          placeholder="Search: a route, a stop or a street"
          ariaLabel="Search alerts"
          className="w-full min-w-0"
          listClassName="w-full max-w-none"
          keep="secondary"
        />
      </div>
      <button type="submit" className="at-btn at-btn-primary">
        Search
      </button>
    </form>
  );
}
