// Pure planted tests: no DB or browser, so no test-guard.
import assert from "node:assert/strict";

const { reviveRows } = await import("../components/panel/sealed");

// Live-feed rows arrive as JSON: ISO strings where SSR rows carry Dates.
// Every timestamp column shape must revive, including the bare `at` that
// events and audit rows use — Time calls date.toISOString() on it, and a
// string there crashed the run detail page after the first poll.
const rows = reviveRows([
  {
    at: "2026-12-23T03:08:15.000Z",
    started_at: "2026-12-23T03:08:15.000Z",
    evaluatedAt: "2026-12-23T03:08:15.000Z",
    title: "2026-12-23T03:08:15.000Z",
    stage: "pr",
  },
]) as Record<string, unknown>[];
assert.ok(rows[0]!.at instanceof Date, "bare at revives to Date");
assert.ok(rows[0]!.started_at instanceof Date, "_at revives to Date");
assert.ok(rows[0]!.evaluatedAt instanceof Date, "At revives to Date");
assert.equal(typeof rows[0]!.title, "string", "non-date keys stay strings");
assert.equal((rows[0]!.at as Date).toISOString(), "2026-12-23T03:08:15.000Z");

console.log("sealed regressions ok");
