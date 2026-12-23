// Pure planted tests: no DB, GitHub or Codex run, so no test-guard.
import assert from "node:assert/strict";

// Planted tests for the Codex second-model reviewer: parsing, rounds, and the merge decision
// treating Codex review as Bugbot's replacement. Pure; no DB, no GitHub, no Codex run.

const { parseCodexFindings, reviewAction, roundFor, reviewCommentBody, feedbackBody, MAX_CODEX_ROUNDS } =
  await import("../lib/codex-review");
const { decideMerge, DEFAULT_POLICY } = await import("../lib/merge-decision");

// Parsing: bare JSON, fenced JSON, prose around it, empty findings, garbage refused.
assert.deepEqual(parseCodexFindings('{"findings":[]}'), [], "clean review parses");
assert.equal(
  parseCodexFindings('```json\n{"findings":[{"severity":"high","title":"boom","detail":"why","path":"a.ts","line":3}]}\n```')[0]?.severity,
  "high",
  "fenced findings parse",
);
assert.equal(
  parseCodexFindings('Here is my review: {"findings":[{"severity":"low","title":"nit"}]} done')[0]?.title,
  "nit",
  "findings inside prose parse",
);
assert.throws(() => parseCodexFindings("looks fine to me"), /parseable/, "prose without JSON is refused");
assert.throws(() => parseCodexFindings('{"findings":[{"severity":"critical","title":"x"}]}'), /parseable/, "unknown severity is refused");

// Rounds: same head keeps the round, a new head is the next round.
const rec = (headSha: string, round: number, state: string, findings: unknown[] = []) =>
  ({ headSha, round, state, findings, at: "2026-12-23T00:00:00Z" }) as any;
assert.equal(roundFor(null, "aaa"), 1);
assert.equal(roundFor(rec("aaa", 1, "findings"), "aaa"), 1, "same head, same round");
assert.equal(roundFor(rec("aaa", 1, "findings"), "bbb"), 2, "new head, next round");

// Action: clean/low-only does nothing, blocking goes back twice, then hands over; failure hands over.
const blocking = [{ severity: "medium", title: "bug", detail: "fix it" }];
assert.equal(reviewAction(rec("a", 1, "clean")), "none");
assert.equal(reviewAction(rec("a", 1, "findings", [{ severity: "low", title: "nit", detail: "" }])), "none", "low is advisory");
assert.equal(reviewAction(rec("a", 1, "findings", blocking)), "request_changes");
assert.equal(reviewAction(rec("a", MAX_CODEX_ROUNDS, "findings", blocking)), "request_changes");
assert.equal(reviewAction(rec("a", MAX_CODEX_ROUNDS + 1, "handover", blocking)), "handover", "past the round cap, the owner decides");
assert.equal(reviewAction(rec("a", 1, "failed")), "handover");
assert.match(reviewCommentBody(rec("abcdef1234", 1, "clean")), /Codex review · round 1/, "comment names the round");
assert.match(feedbackBody(rec("abcdef1234", 1, "findings", blocking)), /medium.*bug/, "feedback carries the finding");

// Merge decision: Codex review on replaces Bugbot (pending Bugbot no longer waits), a pending
// Codex review waits, blocking findings hand over, a clean review lets the merge through.
const basePr = {
  headSha: "abc123",
  mergeable: "mergeable" as const,
  checks: "success" as const,
  bugbot: { review: { state: "pending" as const }, findings: [] },
  files: [],
};
const input = (over: Record<string, unknown>) =>
  ({
    policy: { ...DEFAULT_POLICY, autonomy: "auto", codexReview: true },
    assessment: { recommendation: "merge", confidence: { confident: true } },
    labels: [],
    pr: basePr,
    headSeenAt: 0,
    now: 1000,
    evidence: { state: "verified" },
    runner: { kind: "unavailable", reason: "n/a" },
    trustEdits: [],
    browser: false,
    ...over,
  }) as never;

assert.equal(decideMerge(input({})).outcome, "pending", "no Codex review yet: waits, Bugbot ignored");
assert.match(decideMerge(input({})).reasons.join(" "), /Codex review/, "the wait names Codex, not Bugbot");
const clean = rec("abc123", 1, "clean");
assert.equal(decideMerge(input({ pr: { ...basePr, codexReview: clean } })).outcome, "merge", "clean Codex review merges despite pending Bugbot");
const dirty = rec("abc123", 1, "findings", blocking);
const dirtyDecision = decideMerge(input({ pr: { ...basePr, codexReview: dirty } }));
assert.equal(dirtyDecision.outcome, "handover", "blocking findings stop the merge");
assert.match(dirtyDecision.reasons.join(" "), /sent back to the writing agent/, "and say where they went");
const failed = { ...rec("abc123", 1, "failed"), error: "codex down" };
assert.match(
  decideMerge(input({ pr: { ...basePr, codexReview: failed } })).reasons.join(" "),
  /Codex review didn't complete/,
  "a failed review hands over with its reason",
);
// Codex review off: Bugbot behaves exactly as before.
const bugbotOnly = decideMerge(
  input({ policy: { ...DEFAULT_POLICY, autonomy: "auto", codexReview: false } }),
);
assert.equal(bugbotOnly.outcome, "pending");
assert.match(bugbotOnly.reasons.join(" "), /Bugbot/, "without Codex review, Bugbot still gates");

console.log("codex-review regressions: all passed");
