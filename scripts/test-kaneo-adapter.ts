// Planted tests for the Kaneo adapter mapping. Run: bun scripts/test-kaneo-adapter.ts
import assert from "node:assert";
import { APPROVE_LABEL, KANEO_COLUMNS, kaneoKey, kaneoStopReason, kaneoWriteBack, planKaneoApproval, planKaneoResume } from "../lib/sources/kaneo";
import type { KaneoTask } from "../lib/kaneo";

const task = (over: Partial<KaneoTask>): KaneoTask => ({
  id: "t1",
  number: 124,
  title: "Fix thing",
  status: KANEO_COLUMNS.inProgress,
  labels: [{ id: "l1", name: "factory" }],
  ...over,
});

// Key mapping
assert.equal(kaneoKey(task({})), "SF-124");

// Stop mapping: label removed / moved back / done stop; in-progress+label runs.
assert.equal(kaneoStopReason(task({}), "factory"), undefined);
assert.match(kaneoStopReason(task({ labels: [] }), "factory")!, /label was removed/);
assert.match(kaneoStopReason(task({ status: KANEO_COLUMNS.ready }), "factory", KANEO_COLUMNS.inProgress)!, /moved back/);
assert.match(kaneoStopReason(task({ status: KANEO_COLUMNS.backlog }), "factory", KANEO_COLUMNS.inProgress)!, /moved back/);
assert.match(kaneoStopReason(task({ status: KANEO_COLUMNS.done }), "factory")!, /Done/);
assert.match(kaneoStopReason(undefined, "factory")!, /deleted/);
assert.equal(kaneoStopReason(task({ status: KANEO_COLUMNS.ready }), "factory", KANEO_COLUMNS.ready), undefined);
assert.equal(kaneoStopReason({ ...task({}), labels: undefined }, "factory", KANEO_COLUMNS.inProgress), undefined);

// Write-back: PR lands in In Review, merged moves to Done; failed requeues to Ready without factory label.
const table = kaneoWriteBack("factory");
assert.equal(table.pr?.status, KANEO_COLUMNS.inReview);
assert.equal(table.merged?.status, KANEO_COLUMNS.done);
assert.equal(table.failed?.status, KANEO_COLUMNS.ready);
assert.deepEqual(table.failed?.labels, { add: ["factory-failed"], remove: ["factory"] });
assert.equal(table.waiting?.question, true);

// Question/reply: only human comments after the question resume; ours and delivered are ignored.
const job = {
  external_id: "t1",
  stage_event_id: "e1",
  question: "Which DB?",
  source_state: { state: "in-progress", labels: ["factory"], factoryCommentIds: ["q1", "c0"], questionCommentId: "q1", approvalIntentId: null },
  delivered_reply_ids: [] as string[],
};
const comments = [
  { id: "c0", body: "Picked up", createdAt: "2026-12-23T00:00:00Z" },
  { id: "q1", body: "Which DB?", createdAt: "2026-12-23T00:01:00Z" },
];
assert.equal(planKaneoResume(job, { status: "in-progress", comments }).kind, "wait");
const resumed = planKaneoResume(job, {
  status: "in-progress",
  comments: [...comments, { id: "h1", body: "Local Postgres", createdAt: "2026-12-23T00:02:00Z" }],
});
assert.equal(resumed.kind, "resume");
if (resumed.kind === "resume") assert.equal(resumed.answer, "Local Postgres");
assert.equal(planKaneoResume(job, { status: "done", comments }).kind, "close");
assert.equal(
  planKaneoResume({ ...job, delivered_reply_ids: ["h1"] }, {
    status: "in-progress",
    comments: [...comments, { id: "h1", body: "Local Postgres", createdAt: "2026-12-23T00:02:00Z" }],
  }).kind,
  "wait",
);


// Board approval: Done or the approve label at the PR stage approves; anything else does not.
const prJob = {
  stage: "pr" as const,
  pr_url: "https://github.com/x/y/pull/1",
  source_state: { state: "in-review", labels: ["factory"], factoryCommentIds: [], questionCommentId: null, approvalIntentId: null },
};
assert.equal(planKaneoApproval(prJob, task({ status: KANEO_COLUMNS.done })), "done");
assert.equal(planKaneoApproval(prJob, task({ status: KANEO_COLUMNS.inReview, labels: [{ id: "a", name: APPROVE_LABEL }] })), "label");
assert.equal(planKaneoApproval(prJob, task({ status: KANEO_COLUMNS.inReview })), null);
// The factory's own Done after merging (stage merged) approves nothing again.
assert.equal(planKaneoApproval({ ...prJob, stage: "merged" as const }, task({ status: KANEO_COLUMNS.done })), null);
// Done while implementing approves nothing (and still stops the run).
assert.equal(planKaneoApproval({ ...prJob, stage: "implementing" as const }, task({ status: KANEO_COLUMNS.done })), null);
assert.match(kaneoStopReason(task({ status: KANEO_COLUMNS.done }), "factory", "in-progress", "implementing")!, /Done/);
// Done at the PR stage is approval, not a stop; an already-recorded approval is not repeated.
assert.equal(kaneoStopReason(task({ status: KANEO_COLUMNS.done }), "factory", "in-review", "pr"), undefined);
assert.equal(planKaneoApproval({ ...prJob, source_state: { ...prJob.source_state, state: "done" } }, task({ status: KANEO_COLUMNS.done })), null);
assert.equal(
  planKaneoApproval({ ...prJob, source_state: { ...prJob.source_state, approvalIntentId: "kaneo:approve_merge:x" } }, task({ status: KANEO_COLUMNS.done })),
  null,
);
// No PR, no approval.
assert.equal(planKaneoApproval({ ...prJob, pr_url: null }, task({ status: KANEO_COLUMNS.done })), null);

console.log("kaneo adapter tests: PASS");
