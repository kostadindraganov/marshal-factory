import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../../db/schema";
import { jobs } from "../../db/schema";
import { loadConfig, type FactoryLimits } from "../config";
import type { Stage } from "../events";
import { attemptBranch, jobKey } from "../factory";
import { KaneoError, kaneoClient, type KaneoClient, type KaneoTask } from "../kaneo";
import { NO_OVERRIDES, type SourceOverrides } from "../ticket-overrides";
import type { Job as AnyJob, FileDraft, FiledJob, Reply, ResumePlan, SourceAdapter } from "./types";
import { SourceGoneError } from "./types";

// Kaneo board adapter: Software Factory project, columns are status slugs.
// Ready = to-do with the factory label; claim moves to in-progress; PR and
// merged both land in in-review (Done is only ever set by Jarvis/Kostadin).
export const KANEO_COLUMNS = {
  backlog: "backlog",
  ready: "to-do",
  inProgress: "in-progress",
  inReview: "in-review",
  done: "done",
} as const;

type Job = AnyJob<"kaneo">;
const FAILED_LABEL = "factory-failed";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const hasLabel = (task: KaneoTask, label: string) => (task.labels ?? []).some((l) => same(l.name, label));
export const kaneoKey = (task: Pick<KaneoTask, "number">) => jobKey("SF", task.number ?? 0);

/** Why Kaneo says a claimed task should stop, or undefined while it is still the factory's. */
export function kaneoStopReason(task: KaneoTask | undefined, label: string, recordedState?: string | null): string | undefined {
  if (!task) return "the task was deleted in Kaneo";
  if (task.status === KANEO_COLUMNS.done) return "task moved to Done in Kaneo";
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

/** What reaches Kaneo when a job enters a stage. Merged stops at In Review: Done is Jarvis/Kostadin only. */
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
    status: KANEO_COLUMNS.inReview,
    comment: (j) => `marshal-factory merged ${j.pr_url ?? "the pull request"}. Done is set by Jarvis/Kostadin.`,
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
        const reason = kaneoStopReason(task, d.limits.label, job.source_state.state);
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
      const reason = kaneoStopReason(task, d.limits.label, KANEO_COLUMNS.inProgress);
      if (!reason) return { stop: false };
      return { stop: true, reopen: task!.status === KANEO_COLUMNS.inProgress };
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
