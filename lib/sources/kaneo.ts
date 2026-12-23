import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../../db/schema";
import { intents, jobs } from "../../db/schema";
import { loadConfig, type FactoryLimits } from "../config";
import type { Stage } from "../events";
import { attemptBranch, jobKey } from "../factory";
import { KaneoError, kaneoClient, type KaneoClient, type KaneoTask } from "../kaneo";
import { NO_OVERRIDES, type SourceOverrides } from "../ticket-overrides";
import type { Job as AnyJob, FileDraft, FiledJob, Reply, ResumePlan, SourceAdapter } from "./types";
import { SourceGoneError } from "./types";

// Kaneo board adapter: Software Factory project, columns are status slugs.
// Ready = to-do with the factory label; claim moves to in-progress; PR lands
// in in-review; merged moves to Done automatically (Kostadin, 2026-12-23).
export const KANEO_COLUMNS = {
  backlog: "backlog",
  ready: "to-do",
  inProgress: "in-progress",
  inReview: "in-review",
  done: "done",
} as const;

type Job = AnyJob<"kaneo">;
const FAILED_LABEL = "factory-failed";
/** Putting this label on a task whose PR waits for review approves the merge (Kostadin, 2026-12-23). */
export const APPROVE_LABEL = "approve";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hasLabel = (task: KaneoTask, label: string) => (task.labels ?? []).some((l) => same(l.name, label));
export const kaneoKey = (task: Pick<KaneoTask, "number">) => jobKey("SF", task.number ?? 0);

/** Why Kaneo says a claimed task should stop, or undefined while it is still the factory's. */
export function kaneoStopReason(
  task: KaneoTask | undefined,
  label: string,
  recordedState?: string | null,
  stage?: Stage,
): string | undefined {
  if (!task) return "the task was deleted in Kaneo";
  // At the PR stage Done is the owner's approval (see planKaneoApproval), not a stop.
  if (task.status === KANEO_COLUMNS.done && stage !== "pr") return "task moved to Done in Kaneo";
  // A just-claimed task still sits in Ready until announceClaim moves it; that is
  // not a move back. Only stop when we had already recorded In Progress/In Review.
  const hadMoved = recordedState === KANEO_COLUMNS.inProgress || recordedState === KANEO_COLUMNS.inReview;
  if (hadMoved && (task.status === KANEO_COLUMNS.backlog || task.status === KANEO_COLUMNS.ready)) {
    return `task moved back to ${task.status} in Kaneo`;
  }
  // getTask omits labels; only a labels array without the label means it was removed.
  if (Array.isArray(task.labels) && !hasLabel(task, label)) return `the ${label} label was removed in Kaneo`;
  return undefined;
}

export type KaneoApprovalVia = "done" | "label";
type ApprovalJob = Pick<Job, "stage" | "pr_url" | "source_state">;

/**
 * How the board approved this job's PR, or null. Only a job in pr with an open PR can be
 * approved this way: Done after the factory's own merge (stage merged) and Done/label in any
 * other stage approve nothing. A Done the factory already recorded (recorded state done, from
 * an approval it took or its own merge write-back) is not a fresh approval.
 */
export function planKaneoApproval(job: ApprovalJob, task: KaneoTask | undefined): KaneoApprovalVia | null {
  if (!task || job.stage !== "pr" || !job.pr_url) return null;
  if (job.source_state.approvalIntentId) return null;
  if (task.status === KANEO_COLUMNS.done && job.source_state.state !== KANEO_COLUMNS.done) return "done";
  if (hasLabel(task, APPROVE_LABEL)) return "label";
  return null;
}

type WaitingJob = Pick<Job, "external_id" | "stage_event_id" | "question" | "source_state" | "delivered_reply_ids">;

/** Replies are comments after the factory's question comment that the factory did not post. */
export function planKaneoResume(
  job: WaitingJob,
  board: { status: string; comments: readonly Reply[] },
): ResumePlan {
  if (board.status === KANEO_COLUMNS.done) return { kind: "close", state: "Done" };
  const questionId = job.source_state.questionCommentId;
  if (!questionId) return { kind: "wait" };
  const asked = board.comments.find((c) => c.id === questionId);
  if (!asked) return { kind: "wait" };
  const ours = new Set(job.source_state.factoryCommentIds);
  const delivered = new Set(job.delivered_reply_ids);
  const replies = board.comments
    .filter((c) => c.createdAt > asked.createdAt && !ours.has(c.id) && !delivered.has(c.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (replies.length === 0) return { kind: "wait" };
  return {
    kind: "resume",
    question: job.question ?? asked.body,
    replies,
    answer: replies.map((r) => r.body.trim()).join("\n\n"),
  };
}

type WriteBack = {
  status?: string;
  labels?: { add?: string[]; remove?: string[] };
  comment?: (job: Job) => string;
  question?: boolean;
};

/** What reaches Kaneo when a job enters a stage. Merged moves the task to Done. */
export const kaneoWriteBack = (factoryLabel: string): Partial<Record<Stage, WriteBack>> => ({
  pr: {
    status: KANEO_COLUMNS.inReview,
    comment: (j) =>
      [
        `marshal-factory has a pull request ready for review: ${j.pr_url}`,
        j.stage_summary ?? "",
        j.merge_assessment?.assumptions.length
          ? `**Assumptions I made**\n\n${j.merge_assessment.assumptions.map((a) => `- ${a}`).join("\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
  },
  waiting: {
    question: true,
    comment: (j) => `Kokimoto Factory stopped and needs an answer before it can continue:\n\n${j.question ?? j.stage_summary}`,
  },
  failed: {
    status: KANEO_COLUMNS.ready,
    labels: { add: [FAILED_LABEL], remove: [factoryLabel] },
    comment: (j) =>
      `Kokimoto Factory gave up on this task (attempt ${j.attempt}): ${j.stage_summary}\n\nAdd the \`${factoryLabel}\` label again to retry.`,
  },
  merged: {
    status: KANEO_COLUMNS.done,
    comment: (j) => `Kokimoto Factory merged ${j.pr_url ?? "the pull request"}.`,
  },
});

export type KaneoDeps = {
  client: KaneoClient;
  db: NodePgDatabase<typeof schema>;
  limits: FactoryLimits;
  projectId: string;
  workspaceId: string;
  baseUrl: string;
};

async function runtimeDeps(): Promise<KaneoDeps> {
  const config = loadConfig();
  const { db } = await import("../../db/client");
  return {
    client: kaneoClient({ baseUrl: config.kaneoBaseUrl, apiKey: config.kaneoApiKey ?? "" }),
    db,
    limits: config.factory,
    projectId: config.kaneoProjectId,
    workspaceId: config.kaneoWorkspaceId,
    baseUrl: config.kaneoBaseUrl,
  };
}

const commentIds = sql`coalesce(${jobs.source_state}->'factoryCommentIds', '[]'::jsonb)`;

export function createKaneoAdapter(load: () => KaneoDeps | Promise<KaneoDeps>): SourceAdapter<"kaneo"> {
  let loaded: KaneoDeps | undefined;
  const deps = async () => (loaded ??= await load());
  const taskUrl = (d: KaneoDeps, task: KaneoTask) =>
    `${d.baseUrl.replace(/\/$/, "")}/dashboard/workspace/${d.workspaceId}/project/${d.projectId}/task/${task.id}`;

  async function postComment(d: KaneoDeps, job: Job, body: string, question = false) {
    const posted = await d.client.comment(job.writeback.taskId, body);
    await d.db
      .update(jobs)
      .set({
        source_state: sql`jsonb_set(${jobs.source_state}, '{factoryCommentIds}', case when ${commentIds} ? ${posted.id} then ${commentIds} else ${commentIds} || jsonb_build_array(${posted.id}::text) end)`,
      })
      .where(eq(jobs.id, job.id));
    if (question) {
      await d.db
        .update(jobs)
        .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{questionCommentId}', to_jsonb(${posted.id}::text))` })
        .where(eq(jobs.id, job.id));
    }
    return posted;
  }

  async function recordState(d: KaneoDeps, job: Job, state: string) {
    await d.db
      .update(jobs)
      .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{state}', to_jsonb(${state}::text))` })
      .where(eq(jobs.id, job.id));
  }

  async function labelId(d: KaneoDeps, name: string): Promise<string> {
    const labels = await d.client.workspaceLabels(d.workspaceId);
    const found = labels.find((l) => same(l.name, name));
    return found ? found.id : (await d.client.createLabel(d.workspaceId, name)).id;
  }

  async function applyLabels(d: KaneoDeps, taskId: string, labels: WriteBack["labels"]) {
    if (!labels) return;
    const task = await d.client.getTask(taskId);
    for (const name of labels.add ?? []) {
      if (!hasLabel(task, name)) await d.client.attachLabel(await labelId(d, name), taskId);
    }
    for (const name of labels.remove ?? []) {
      for (const instance of (task.labels ?? []).filter((l) => same(l.name, name))) {
        await d.client.detachLabel(instance.id);
      }
    }
  }

  const gone = (error: unknown) => error instanceof KaneoError && error.status === 404;

  return {
    source: "kaneo",

    async ready() {
      const d = await deps();
      const tasks = await d.client.listTasks(d.projectId, KANEO_COLUMNS.ready);
      return tasks
        .filter((t) => hasLabel(t, d.limits.label))
        .map((t) => ({
          externalId: t.id,
          key: kaneoKey(t),
          title: t.title,
          url: taskUrl(d, t),
          description: t.description ?? null,
          writeback: { kind: "kaneo" as const, taskId: t.id },
          sourceState: {
            state: t.status,
            labels: (t.labels ?? []).map((l) => l.name),
            factoryCommentIds: [],
            questionCommentId: null,
            approvalIntentId: null,
          },
        }));
    },

    async announceClaim(job) {
      if (job.source_state.state === KANEO_COLUMNS.inProgress) return;
      const d = await deps();
      await d.client.setStatus(job.writeback.taskId, KANEO_COLUMNS.inProgress);
      if (job.attempt > 1) await applyLabels(d, job.writeback.taskId, { remove: [FAILED_LABEL] });
      await postComment(
        d,
        job,
        job.attempt > 1
          ? `Picked up by Kokimoto Factory again (attempt ${job.attempt}, branch ${attemptBranch(job.key, job.attempt)}).`
          : "Picked up by Kokimoto Factory.",
      );
      await recordState(d, job, KANEO_COLUMNS.inProgress);
    },

    async writeBack(job, transition) {
      try {
        const d = await deps();
        const action = kaneoWriteBack(d.limits.label)[transition.stage];
        if (!action) return false;
        if (action.status) await d.client.setStatus(job.writeback.taskId, action.status);
        await applyLabels(d, job.writeback.taskId, action.labels);
        if (action.comment) await postComment(d, job, action.comment(job), action.question);
        if (action.status) await recordState(d, job, action.status);
        if (transition.stage === "pr") {
          await d.db
            .update(jobs)
            .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{approvalIntentId}', 'null'::jsonb)` })
            .where(eq(jobs.id, job.id));
        }
        return true;
      } catch (error) {
        if (gone(error)) throw new SourceGoneError((error as Error).message);
        throw error;
      }
    },

    async replies(job) {
      const d = await deps();
      const [task, comments] = await Promise.all([
        d.client.getTask(job.external_id),
        d.client.comments(job.external_id),
      ]);
      return planKaneoResume(job, {
        status: task.status,
        comments: comments.map((c) => ({ id: c.id, body: c.content, createdAt: c.createdAt })),
      });
    },

    async stopWanted(open) {
      const d = await deps();
      const wanted = [];
      for (const job of open) {
        let task: KaneoTask | undefined;
        try {
          task = await d.client.getTask(job.external_id);
        } catch (error) {
          if (!gone(error)) throw error;
        }
        const reason = kaneoStopReason(task, d.limits.label, job.source_state.state, job.stage);
        if (reason) wanted.push({ job, reason });
      }
      return wanted;
    },

    async confirmStop(externalId) {
      const d = await deps();
      let task: KaneoTask | undefined;
      try {
        task = await d.client.getTask(externalId);
      } catch (error) {
        if (!gone(error)) throw error;
        return { stop: true, reopen: false };
      }
      const [row] = await d.db.select({ stage: jobs.stage }).from(jobs).where(eq(jobs.external_id, externalId));
      const reason = kaneoStopReason(task, d.limits.label, KANEO_COLUMNS.inProgress, row?.stage);
      if (!reason) return { stop: false };
      return { stop: true, reopen: task!.status === KANEO_COLUMNS.inProgress };
    },

    async approvals(open) {
      const prJobs = open.filter((j) => j.stage === "pr" && j.pr_url);
      if (prJobs.length === 0) return [];
      const d = await deps();
      await labelId(d, APPROVE_LABEL); // the label exists on the board even before first use
      const tasks = new Map((await d.client.listTasks(d.projectId)).map((t) => [t.id, t]));
      const approved: { job: Job; via: string }[] = [];
      for (const job of prJobs) {
        const task = tasks.get(job.external_id);
        const via = planKaneoApproval(job, task);
        if (!via || !task) continue;
        // Idempotent: an unhandled board approval for this job is reused, never duplicated.
        const [openIntent] = await d.db
          .select({ id: intents.id, detail: intents.detail })
          .from(intents)
          .where(and(eq(intents.job_id, job.id), eq(intents.kind, "approve_merge"), isNull(intents.handled_at)));
        let intentId = openIntent && (openIntent.detail ?? "").includes('"via":"kaneo"') ? openIntent.id : null;
        if (!intentId) {
          intentId = `kaneo:approve_merge:${randomUUID()}`;
          await d.db
            .insert(intents)
            .values({
              id: intentId,
              kind: "approve_merge",
              job_id: job.id,
              pr_url: job.pr_url,
              detail: JSON.stringify({ actor: "kaneo board", headSha: null, via: "kaneo" }),
              created_at: new Date(),
            })
            .onConflictDoNothing();
        }
        await d.db
          .update(jobs)
          .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{approvalIntentId}', to_jsonb(${intentId}::text))` })
          .where(eq(jobs.id, job.id));
        if (via === "label") {
          for (const instance of (task.labels ?? []).filter((l) => same(l.name, APPROVE_LABEL))) {
            await d.client.detachLabel(instance.id);
          }
        } else {
          await recordState(d, job, KANEO_COLUMNS.done);
        }
        await postComment(
          d,
          job,
          via === "done"
            ? "Approved from the Kaneo board (moved to Done) — Kokimoto Factory is merging the pull request."
            : "Approved from the Kaneo board (approve label) — Kokimoto Factory is merging the pull request.",
        );
        approved.push({ job, via });
      }
      return approved;
    },

    async approvalRefused(job, reason) {
      const d = await deps();
      const [row] = await d.db.select({ stage: jobs.stage }).from(jobs).where(eq(jobs.id, job.id));
      if (row?.stage !== "pr") return; // merged meanwhile; Done is right
      await d.client.setStatus(job.writeback.taskId, KANEO_COLUMNS.inReview);
      await d.db
        .update(jobs)
        .set({
          source_state: sql`jsonb_set(jsonb_set(${jobs.source_state}, '{state}', to_jsonb(${KANEO_COLUMNS.inReview}::text)), '{approvalIntentId}', 'null'::jsonb)`,
        })
        .where(eq(jobs.id, job.id));
      await postComment(d, job, `The board approval could not merge the pull request: ${reason}\n\nBack in In Review — approve again from the board, the inbox, or GitHub once it is fixed.`);
    },

    async note(job, _key, body) {
      await postComment(await deps(), job, body);
    },

    async labels(job) {
      const d = await deps();
      return ((await d.client.getTask(job.writeback.taskId)).labels ?? []).map((l) => l.name);
    },

    async reopen(job) {
      const d = await deps();
      await d.client.setStatus(job.writeback.taskId, KANEO_COLUMNS.ready);
    },

    async requeue(job) {
      const d = await deps();
      await d.client.setStatus(job.writeback.taskId, KANEO_COLUMNS.ready);
      await applyLabels(d, job.writeback.taskId, { add: [d.limits.label], remove: [FAILED_LABEL] });
    },

    async acknowledgeReplies(job) {
      await postComment(await deps(), job, "Answer received, resuming.");
    },

    overrides: (): SourceOverrides => NO_OVERRIDES,
    describe: (job) => `Kaneo task ${job.key}`,
  };
}

/** Files a new job as a Ready task with the factory label; the runner's poll claims it. */
export function kaneoFiler(deps: KaneoDeps) {
  return async (draft: FileDraft): Promise<FiledJob> => {
    const task = await deps.client.createTask(deps.projectId, {
      title: draft.title,
      description: draft.description,
      status: KANEO_COLUMNS.ready,
    });
    const labels = await deps.client.workspaceLabels(deps.workspaceId);
    const attach = async (name: string) => {
      const found = labels.find((l) => same(l.name, name));
      const id = found ? found.id : (await deps.client.createLabel(deps.workspaceId, name)).id;
      await deps.client.attachLabel(id, task.id);
    };
    await attach(deps.limits.label);
    for (const tag of draft.tags ?? []) await attach(tag);
    for (const l of draft.labels ?? []) await attach(`${l.group}: ${l.name}`);
    return {
      key: kaneoKey(task),
      url: `${deps.baseUrl.replace(/\/$/, "")}/dashboard/workspace/${deps.workspaceId}/project/${deps.projectId}/task/${task.id}`,
    };
  };
}

const fileFromEnv = async (draft: FileDraft) => {
  const apiKey = process.env.KANEO_API_KEY;
  if (!apiKey) throw new Error("KANEO_API_KEY is not set, so the panel cannot file jobs in Kaneo");
  const { db } = await import("../../db/client");
  return kaneoFiler({
    client: kaneoClient({ baseUrl: process.env.KANEO_BASE_URL ?? "https://dashboard.kokimoto.net", apiKey }),
    db,
    limits: { label: process.env.FACTORY_LABEL ?? "factory" } as FactoryLimits,
    projectId: process.env.KANEO_PROJECT_ID ?? "l03oktdmv53u9lywcy685oq3",
    workspaceId: process.env.KANEO_WORKSPACE_ID ?? "RiMgnkVHNjtk2R1ByT9M3AVVFKKOMTUo",
    baseUrl: process.env.KANEO_BASE_URL ?? "https://dashboard.kokimoto.net",
  })(draft);
};

const replyFromEnv = async (job: Job, _requestId: string, body: string) => {
  const apiKey = process.env.KANEO_API_KEY;
  if (!apiKey) throw new Error("KANEO_API_KEY is not set, so the panel cannot answer in Kaneo");
  const client = kaneoClient({ baseUrl: process.env.KANEO_BASE_URL ?? "https://dashboard.kokimoto.net", apiKey });
  await client.comment(job.writeback.taskId, body);
};

export const kaneo: SourceAdapter<"kaneo"> = {
  ...createKaneoAdapter(runtimeDeps),
  file: fileFromEnv,
  reply: replyFromEnv,
};
