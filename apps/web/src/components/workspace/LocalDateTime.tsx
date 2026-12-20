"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * A date in the contributor's own locale and time zone. The server renders in UTC
 * with a fixed locale, so formatting with the browser's locale during the first
 * render made the hydrated text differ from the server HTML (React error #418).
 * The server HTML and the hydration render both show the fixed UTC form; the
 * browser's local form replaces it right after hydration.
 */
export function LocalDateTime({ value, dateOnly = false }: { value: string; dateOnly?: boolean }) {
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return <>{value}</>;
  const text = hydrated
    ? dateOnly ? date.toLocaleDateString() : date.toLocaleString()
    : date.toLocaleString("en-US", {
        timeZone: "UTC",
        dateStyle: "medium",
        ...(dateOnly ? {} : { timeStyle: "short" })
      }) + (dateOnly ? "" : " UTC");
  return <time dateTime={date.toISOString()}>{text}</time>;
}
