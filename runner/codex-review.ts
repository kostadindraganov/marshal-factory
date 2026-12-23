import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { jobs } from "../db/schema";
import {
  CODEX_REVIEW_MARKER,
  feedbackBody,
  parseCodexFindings,
  reviewAction,
  reviewCommentBody,
  reviewPrompt,
  roundFor,
  type CodexReviewRecord,
} from "../lib/codex-review";
import { github } from "../lib/github/pulls";
import type { MergeDecision } from "../lib/merge-decision";
import { parseJob } from "../lib/sources";
import type { Job } from "../lib/sources/types";
import { requestChanges } from "./inbox";
import { storedDecision } from "./merge-service";

// The second-model reviewer pass. When a job sits in pr and its repo has Codex review on, the
// runner reviews the PR diff at the exact head with Codex headless, read-only, in the background
// (a review takes minutes; the tick must not wait). The record lands on jobs.merge_decision as
// codexReview, one marker comment on the PR keeps the result, and medium/high findings go back
// to the writing agent through requestChanges, at most MAX_CODEX_ROUNDS rounds, then handover.
// With Codex review on, the merge decision ignores Bugbot for that repo (lib/merge-decision.ts).

const CODEX_TIMEOUT_MS = 10 * 60_000;
const inFlight = new Set<string>();

async function runCodex(prompt: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-review-"));
  const outFile = join(dir, "last-message.txt");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "codex",
        ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", dir, "-o", outFile, "-"],
        { cwd: dir, env: { ...process.env, HOME: process.env.HOME ?? "/home/factory" }, stdio: ["pipe", "ignore", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-2000)));
      const timer = setTimeout(() => child.kill("SIGKILL"), CODEX_TIMEOUT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`codex exec exited ${code}: ${stderr.trim().slice(-500)}`));
      });
      child.stdin.end(prompt);
    });
    return await readFile(outFile, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Stores the record on the job's merge decision, creating a minimal one when autonomy is off and none exists yet. */
async function storeRecord(job: Job, record: CodexReviewRecord) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, job.id));
  if (!row) return;
  const current = storedDecision(parseJob(row));
  if (current) {
    await db
      .update(jobs)
      .set({ merge_decision: sql`jsonb_set(${jobs.merge_decision}, '{codexReview}', ${JSON.stringify(record)}::jsonb)` })
      .where(eq(jobs.id, job.id));
    return;
  }
  const decision: MergeDecision = {
    outcome: "handover",
    reasons: [],
    autonomy: "off",
    evaluatedAt: record.at,
    headSha: record.headSha,
    headSeenAt: record.at,
    stageEventId: job.stage_event_id,
    codexReview: record,
  };
  await db.update(jobs).set({ merge_decision: decision }).where(eq(jobs.id, job.id));
}

async function finishReview(job: Job, headSha: string, round: number) {
  let record: CodexReviewRecord;
  try {
    const diff = await github.pullDiff(job.pr_url!);
    const answer = await runCodex(reviewPrompt({ prUrl: job.pr_url!, headSha, diff }));
    const findings = parseCodexFindings(answer);
    record = {
      headSha,
      round,
      state: findings.some((f) => f.severity !== "low") ? "findings" : "clean",
      findings,
      at: new Date().toISOString(),
    };
    if (reviewAction(record) === "handover") record.state = "handover";
  } catch (error) {
    record = {
      headSha,
      round,
      state: "failed",
      findings: [],
      at: new Date().toISOString(),
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    };
  }
  // The head may have moved while Codex read it; a stale review is dropped, the next tick re-reviews.
  const detail = await github.pullDetail(job.pr_url!).catch(() => null);
  if (!detail || detail.state !== "open" || detail.headSha !== headSha) return;
  await github.upsertComment(job.pr_url!, CODEX_REVIEW_MARKER, reviewCommentBody(record));
  await storeRecord(job, record);
  if (reviewAction(record) === "request_changes") {
    const result = await requestChanges(job.id, {
      from: "panel",
      id: `codex-review:${job.key}:${headSha}`,
      actor: "Codex review",
      body: feedbackBody(record),
    });
    if ("refused" in result) {
      await storeRecord(job, { ...record, state: "handover", error: result.refused.slice(0, 500) });
    }
  }
}

/**
 * The review record for the job's current head, starting a background review when this head has
 * none. Returns the pending record while Codex runs, so the merge decision waits for it.
 */
export async function ensureCodexReview(job: Job, previous: MergeDecision | null): Promise<CodexReviewRecord | null> {
  if (!job.pr_url) return null;
  const detail = await github.pullDetail(job.pr_url);
  if (detail.state !== "open") return previous?.codexReview ?? null;
  const existing = previous?.codexReview;
  if (existing && existing.headSha === detail.headSha && existing.state !== "pending") return existing;
  const round = roundFor(existing, detail.headSha);
  const key = `${job.id}:${detail.headSha}`;
  if (!inFlight.has(key)) {
    inFlight.add(key);
    void finishReview(job, detail.headSha, round)
      .catch((error) => console.error("codex-review", job.key, error instanceof Error ? error.message : String(error)))
      .finally(() => inFlight.delete(key));
  }
  return { headSha: detail.headSha, round, state: "pending", findings: [], at: existing?.at ?? new Date().toISOString() };
}
