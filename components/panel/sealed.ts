import { useEffect, useRef, useState } from "react";
import { liveUpdates } from "@/lib/live-mode";

// Local live updates: the /api/live/* routes return fresh rows; the panel
// polls them (replaces Neon Realtime). Feed shape is unchanged for callers.
export type Feed<Row> = {
  initialData: Row[];
  sealedQuery: unknown | null;
};

export type FeedStatus = "live" | "connecting" | "off";

const POLL_MS = 4000;
// `at` alone too: events and audit rows carry their timestamp in a bare `at` column.
const DATE_KEYS = /(?:^at$|_at|At|_date|Date)$/;

/** JSON rows carry ISO strings where SSR rows carry Dates; revive them. */
export function reviveRows<Row>(rows: Row[]): Row[] {
  for (const row of rows as Record<string, unknown>[]) {
    if (!row || typeof row !== "object") continue;
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === "string" && DATE_KEYS.test(key) && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
        row[key] = new Date(value);
      }
    }
  }
  return rows;
}

function useLiveFeed<Row>(feed: Feed<Row>, path: string) {
  const [rows, setRows] = useState(feed.initialData);
  const [status, setStatus] = useState<FeedStatus>("connecting");
  const first = useRef(true);
  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      if (document.visibilityState === "hidden") return;
      try {
        const res = await fetch(path, { method: "POST" });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { rows?: Row[] };
        if (!stopped && Array.isArray(data.rows)) {
          setRows(reviveRows(data.rows));
          setStatus("live");
        }
      } catch {
        if (!stopped) setStatus("connecting");
      }
    };
    if (first.current) first.current = false;
    const timer = setInterval(() => void poll(), POLL_MS);
    void poll();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [path]);
  return { rows, status };
}

function useServerFeed<Row>(feed: Feed<Row>) {
  return { rows: feed.initialData, status: "off" as FeedStatus };
}

export const useFeed = liveUpdates ? useLiveFeed : useServerFeed;
