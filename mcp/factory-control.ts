import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { db } from "../db/client";
import { jobs, machines } from "../db/schema";
import { archiveJobs, unarchiveJobs } from "../lib/archive-actions";
import { executionSchema } from "../lib/execution";
import { installationRepos } from "../lib/github/installation";
import { inboxItems, inboxKind, inboxReason } from "../lib/inbox";
import {
  answerQuestion, approveMerge, closeJob, dismissJob, fileFollowUp, intentOutcome,
  requestChanges, retryFailed, retryStop, type InboxDeps,
} from "../lib/inbox-actions";
import { reportedHarnesses, reportedSlack, isOnline } from "../lib/machine";
import { autonomySchema } from "../lib/merge-decision";
import { createJob } from "../lib/new-job";
import {
  notificationConfigSchema, parseNotificationConfig, readNotifications,
  requestSlackTest, saveNotifications,
} from "../lib/notifications";
import {
  addRepository, listAddable, rebuildRepoImage, retryOnboarding,
  writeNewRepository, writeRepoRequest,
} from "../lib/repo-onboarding";
import {
  makeDefaultRepo, readRegistry, readRepoStats, saveRepository,
  writeDefaultRepo, writeRepository,
} from "../lib/repositories";
import {
  readSettings, resolveExecution, saveSettings, writeSettings,
} from "../lib/settings";
import { displayName } from "../lib/repo-name";
import { panelSource, sourceFor } from "../lib/sources";
import type { JobId } from "../lib/sources/shapes";

// Kokimoto Factory control MCP: the panel's own actions and settings, for Jarvis/BOSS/agents in
// Archestra. Token-authenticated, tailnet-only (Tailscale Serve). Acts as the factory owner, so
// every write goes through the same validation as the panel. Secret VALUES are never read or
// written here: repo secret names only; saving secret values stays in the panel.

const PORT = Number(process.env.FACTORY_CONTROL_PORT ?? 3010);
const TOKEN = process.env.FACTORY_CONTROL_TOKEN ?? "";
const ownerEmail = (process.env.FACTORY_OWNER_EMAILS ?? "").split(",")[0]?.trim() ?? "";
const user = async () => ({ email: ownerEmail, emailVerified: true });
const ACTOR = "mcp:factory-control";
const harnesses = async () => reportedHarnesses(await db.select().from(machines), Date.now());
const registry = () => readRegistry(db);

const newJobDeps = {
  user,
  file: (draft: Parameters<NonNullable<ReturnType<typeof panelSource>["file"]>>[0]) => panelSource().file!(draft),
  harnesses,
  registry,
};
const inboxDeps: InboxDeps = {
  db,
  user,
  reply: async (job, requestId, body) => {
    const reply = sourceFor(job.source).reply;
    if (!reply) throw new Error(`${job.source} jobs can't be answered from the panel`);
    await reply(job, requestId, body);
  },
  newJob: newJobDeps,
};

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });
const outcome = (r: { ok: boolean; message?: string }) => (r.ok ? text(r) : fail(r.message ?? "Failed."));

function repoView(row: Awaited<ReturnType<typeof readRegistry>>[number]) {
  const detail = (row.onboarding_detail ?? {}) as { secretsSet?: string[]; recipe?: unknown };
  return {
    repo: row.repo,
    displayName: displayName(row),
    isDefault: row.is_default,
    enabled: row.enabled,
    provider: row.provider,
    execution: row.execution,
    merging: row.autonomy,
    requireBugbot: row.require_bugbot,
    codexReview: row.codex_review ?? false,
    onboardingState: row.onboarding_state,
    secretNamesSet: detail.secretsSet ?? [],
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

async function jobByKey(keyOrId: string) {
  const rows = await db.select().from(jobs).where(eq(jobs.key, keyOrId));
  if (rows[0]) return rows[0];
  const byId = await db.select().from(jobs).where(eq(jobs.id, keyOrId as JobId));
  return byId[0] ?? null;
}

function jobView(job: typeof jobs.$inferSelect, full = false) {
  const kind = inboxKind(job);
  const base = {
    id: job.id, key: job.key, title: job.title, url: job.url, repo: job.repo,
    stage: job.stage, stageSummary: job.stage_summary, prUrl: job.pr_url,
    question: job.question, attempt: job.attempt, provider: job.provider, model: job.model,
    execution: job.execution, machineId: job.machine_id, inboxKind: kind,
    inboxReason: kind ? inboxReason({ kind, job, decision: null, at: job.updated_at }) : null,
    claimedAt: job.claimed_at, updatedAt: job.updated_at,
  };
  if (!full) return base;
  return {
    ...base, description: job.description, answer: job.answer,
    mergeAssessment: job.merge_assessment, mergeDecision: job.merge_decision,
    evidence: job.evidence, previousFailure: job.previous_failure,
    dismissedAt: job.dismissed_at, archivedAt: job.archived_at,
  };
}

export function mergeNotifications(current: unknown, patch: Record<string, unknown>) {
  const base = parseNotificationConfig(current) as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...base, ...patch };
  if (patch.events && typeof patch.events === "object") {
    merged.events = { ...(base.events as object), ...(patch.events as object) };
  }
  return notificationConfigSchema.parse(merged);
}

function buildServer() {
  const server = new McpServer({ name: "kokimoto-factory-control", version: "1.0.0" });

  server.registerTool("list_jobs", {
    title: "List factory jobs",
    description: "READ. List Kokimoto Factory jobs, newest first. Filter by stage and/or repo.",
    inputSchema: {
      stage: z.string().optional(), repo: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(30),
    },
  }, async ({ stage, repo, limit }) => {
    let rows = await db.select().from(jobs).orderBy(desc(jobs.claimed_at)).limit(200);
    if (stage) rows = rows.filter((j) => j.stage === stage);
    if (repo) rows = rows.filter((j) => j.repo === repo);
    return text(rows.slice(0, limit).map((j) => jobView(j)));
  });

  server.registerTool("get_job", {
    title: "Get one factory job",
    description: "READ. Full detail of one job by key (e.g. SF-6) or id: stage, PR, question, merge assessment/decision, evidence.",
    inputSchema: { key: z.string().min(1) },
  }, async ({ key }) => {
    const job = await jobByKey(key);
    return job ? text(jobView(job, true)) : fail(`No job ${key}.`);
  });

  server.registerTool("get_factory_state", {
    title: "Factory state: machines and inbox",
    description: "READ. Machines (online, harnesses/models they report, Slack configured) and the inbox: everything waiting on the owner, with reasons.",
    inputSchema: {},
  }, async () => {
    const [machineRows, jobRows] = await Promise.all([
      db.select().from(machines),
      db.select().from(jobs).orderBy(desc(jobs.claimed_at)).limit(200),
    ]);
    const now = Date.now();
    return text({
      machines: machineRows.map((m) => ({
        id: m.id, name: m.name, online: isOnline(m.last_seen_at, now), lastSeenAt: m.last_seen_at,
      })),
      harnesses: await harnesses(),
      slack: reportedSlack(machineRows, now),
      inbox: inboxItems(jobRows).map((i) => ({
        kind: i.kind, key: i.job.key, reason: inboxReason(i as never), at: i.at,
      })),
    });
  });

  server.registerTool("create_task", {
    title: "Create a factory task",
    description: "WRITE. File a new job the way the panel's New job does: a Kaneo task in Ready with the factory label, which the runner claims. Unset provider/execution/repo means Settings/default repo decide.",
    inputSchema: {
      title: z.string().trim().min(3).max(200),
      description: z.string().trim().max(10_000).default(""),
      provider: z.string().trim().min(1).optional(),
      execution: executionSchema.optional(),
      repo: z.string().trim().min(1).optional(),
    },
  }, async (input) => outcome(await createJob(newJobDeps, { ...input, requestId: randomUUID() })));

  server.registerTool("job_action", {
    title: "Act on a job (inbox actions)",
    description: "WRITE. One inbox action on a job by key. approve_merge merges the PR through the runner: NEVER call approve_merge without Kostadin's explicit approval of that exact merge. request_changes/answer_question/close/file_follow_up/retry_failed need body. headSha pins approve_merge to the reviewed head.",
    inputSchema: {
      key: z.string().min(1),
      action: z.enum(["approve_merge", "request_changes", "answer_question", "close", "file_follow_up", "retry_failed", "retry_stop", "dismiss", "archive", "unarchive"]),
      body: z.string().max(20_000).optional(),
      headSha: z.string().nullable().optional(),
    },
  }, async ({ key, action, body, headSha }) => {
    const job = await jobByKey(key);
    if (!job) return fail(`No job ${key}.`);
    const rid = randomUUID();
    const needBody = ["request_changes", "answer_question", "close", "file_follow_up", "retry_failed"];
    if (needBody.includes(action) && !body?.trim()) return fail(`${action} needs body.`);
    switch (action) {
      case "approve_merge": return outcome(await approveMerge(inboxDeps, job.id, rid, headSha ?? null));
      case "request_changes": return outcome(await requestChanges(inboxDeps, job.id, rid, body!));
      case "answer_question": return outcome(await answerQuestion(inboxDeps, job.id, rid, body!));
      case "close": return outcome(await closeJob(inboxDeps, job.id, rid, body!));
      case "file_follow_up": return outcome(await fileFollowUp(inboxDeps, job.id, rid, body!));
      case "retry_failed": return outcome(await retryFailed(inboxDeps, job.id, rid, body!));
      case "retry_stop": return outcome(await retryStop(inboxDeps, job.id, rid));
      case "dismiss": return outcome(await dismissJob(inboxDeps, job.id));
      case "archive": return outcome(await archiveJobs(inboxDeps, [job.id]));
      case "unarchive": return outcome(await unarchiveJobs(inboxDeps, [job.id]));
    }
  });

  server.registerTool("intent_outcome", {
    title: "Intent outcome",
    description: "READ. Outcome of an intent recorded by job_action or a Slack test: pending, done or failed, with the runner's message.",
    inputSchema: { intentId: z.string().min(1) },
  }, async ({ intentId }) => text(await intentOutcome(inboxDeps, intentId)));

  server.registerTool("list_repositories", {
    title: "List repositories and their settings",
    description: "READ. Every registered repository with ALL its panel settings (display name, default, enabled, provider, execution, merging, require Bugbot, Codex review, onboarding, secret names set) and job stats.",
    inputSchema: {},
  }, async () => {
    const [rows, stats] = await Promise.all([registry(), readRepoStats(db)]);
    return text(rows.map((r) => ({ ...repoView(r), stats: stats.find((s) => s.repo === r.repo) ?? null })));
  });

  server.registerTool("get_repository_settings", {
    title: "Get repository settings",
    description: "READ. All panel settings of one repository (owner/name).",
    inputSchema: { repo: z.string().min(1) },
  }, async ({ repo }) => {
    const row = (await registry()).find((r) => r.repo === repo);
    return row ? text(repoView(row)) : fail(`${repo} is not a registered repository.`);
  });

  server.registerTool("update_repository_settings", {
    title: "Update repository settings",
    description: "WRITE. Partial update of a repository's panel settings; omitted fields keep their values. displayName, enabled (takes new jobs), isDefault, provider (harness id, null = Settings decide), execution (local/modal, null = Settings), merging (off/trial/auto), requireBugbot, codexReview. Same validation as the panel.",
    inputSchema: {
      repo: z.string().min(1),
      displayName: z.string().trim().min(1).max(60).optional(),
      enabled: z.boolean().optional(),
      isDefault: z.boolean().optional(),
      provider: z.string().trim().min(1).nullable().optional(),
      execution: executionSchema.nullable().optional(),
      merging: autonomySchema.optional(),
      requireBugbot: z.boolean().optional(),
      codexReview: z.boolean().optional(),
    },
  }, async (patch) => {
    const row = (await registry()).find((r) => r.repo === patch.repo);
    if (!row) return fail(`${patch.repo} is not a registered repository.`);
    const saved = await saveRepository(
      { user, registry, harnesses, save: (choice, by) => writeRepository(db, choice, by, new Date()) },
      {
        repo: row.repo,
        displayName: patch.displayName ?? displayName(row),
        enabled: patch.enabled ?? row.enabled,
        provider: patch.provider !== undefined ? patch.provider : row.provider,
        execution: patch.execution !== undefined ? patch.execution : row.execution,
        autonomy: patch.merging ?? row.autonomy,
        requireBugbot: patch.requireBugbot ?? row.require_bugbot,
        codexReview: patch.codexReview ?? row.codex_review ?? false,
      },
    );
    if (!saved.ok) return outcome(saved);
    if (patch.isDefault && !row.is_default) {
      const moved = await makeDefaultRepo(
        { user, registry, save: (repo, by) => writeDefaultRepo(db, repo, by, new Date()) },
        { repo: row.repo },
      );
      if (!moved.ok) return outcome(moved);
    }
    const after = (await registry()).find((r) => r.repo === row.repo)!;
    return text({ ok: true, repository: repoView(after) });
  });

  server.registerTool("repository_admin", {
    title: "Repository admin: add, onboarding, image",
    description: "WRITE (list_addable is READ). list_addable: repos the GitHub App reaches that can be added. add: register + onboard a repo. retry_onboarding / rebuild_image: the panel's onboarding actions. Saving secret VALUES is deliberately not here; that stays in the panel.",
    inputSchema: {
      action: z.enum(["list_addable", "add", "retry_onboarding", "rebuild_image"]),
      repo: z.string().min(1).optional(),
    },
  }, async ({ action, repo }) => {
    const installable = () => installationRepos();
    if (action === "list_addable") return text(await listAddable({ user, registry, installable }));
    if (!repo) return fail(`${action} needs repo.`);
    if (action === "add") {
      return outcome(await addRepository(
        { user, registry, installable, create: (r, by) => writeNewRepository(db, r, by, new Date()), syncLabels: (g) => panelSource().panelSyncLabelGroups!(g) },
        { repo },
      ));
    }
    const deps = { user, registry, request: (kind: "onboard_repo" | "rebuild_repo_image", r: string) => writeRepoRequest(db, kind, r, new Date()) };
    return outcome(action === "retry_onboarding" ? await retryOnboarding(deps, { repo }) : await rebuildRepoImage(deps, { repo }));
  });

  server.registerTool("get_factory_settings", {
    title: "Get factory settings",
    description: "READ. All global panel Settings: default harness provider + model, run jobs on (execution), Slack notifications (target, channelId, events questions/reviews/failures/reverts/stops/merges, quietHours), plus the harnesses/models machines report.",
    inputSchema: {},
  }, async () => {
    const [saved, notif] = await Promise.all([readSettings(db), readNotifications(db)]);
    return text({
      provider: saved?.provider ?? null,
      model: saved?.model ?? null,
      execution: resolveExecution(saved),
      notifications: parseNotificationConfig(notif?.config),
      harnesses: await harnesses(),
      updatedAt: saved?.updated_at ?? null,
      updatedBy: saved?.updated_by ?? null,
    });
  });

  server.registerTool("update_factory_settings", {
    title: "Update factory settings",
    description: "WRITE. Partial update of global Settings; omitted fields keep their values. provider + model (default harness), execution (local/modal), notifications partial (target owner/channel/off, channelId, events{questions,reviews,failures,reverts,stops,merges}, quietHours{start,end,timeZone} or null). slackTest=true sends a Slack test message. Same validation as the panel.",
    inputSchema: {
      provider: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      execution: executionSchema.optional(),
      notifications: z.object({
        target: z.enum(["owner", "channel", "off"]).optional(),
        channelId: z.string().trim().nullable().optional(),
        events: z.object({
          questions: z.boolean().optional(), reviews: z.boolean().optional(),
          failures: z.boolean().optional(), reverts: z.boolean().optional(),
          stops: z.boolean().optional(), merges: z.boolean().optional(),
        }).optional(),
        quietHours: z.object({
          start: z.string(), end: z.string(), timeZone: z.string(),
        }).nullable().optional(),
      }).optional(),
      slackTest: z.boolean().optional(),
    },
  }, async (patch) => {
    if (patch.provider !== undefined || patch.model !== undefined || patch.execution !== undefined) {
      const saved = await readSettings(db);
      const provider = patch.provider ?? saved?.provider;
      const model = patch.model ?? saved?.model;
      if (!provider || !model) return fail("No saved harness yet: give both provider and model.");
      const r = await saveSettings(
        { user, harnesses, save: (choice, by) => writeSettings(db, choice, by, new Date()) },
        { provider, model, execution: patch.execution ?? resolveExecution(saved) },
      );
      if (!r.ok) return outcome(r);
    }
    if (patch.notifications) {
      const current = await readNotifications(db);
      let merged;
      try {
        merged = mergeNotifications(current?.config, patch.notifications as Record<string, unknown>);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      const r = await saveNotifications(
        { db, user, slackConfigured: async () => reportedSlack(await db.select().from(machines), Date.now())?.configured ?? false },
        merged,
      );
      if (!r.ok) return outcome(r);
    }
    if (patch.slackTest) {
      const r = await requestSlackTest(
        { db, user, slackConfigured: async () => reportedSlack(await db.select().from(machines), Date.now())?.configured ?? false },
        randomUUID(),
      );
      if (!r.ok) return outcome(r);
      return text({ ok: true, slackTestIntentId: r.intentId, actor: ACTOR });
    }
    return text({ ok: true, actor: ACTOR });
  });

  return server;
}

function authorized(req: import("node:http").IncomingMessage) {
  if (!TOKEN) return false;
  const header = req.headers.authorization ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

if (process.argv[1]?.endsWith("factory-control.ts")) {
  if (!TOKEN) throw new Error("FACTORY_CONTROL_TOKEN is not set");
  if (!ownerEmail) throw new Error("FACTORY_OWNER_EMAILS is not set");
  const http = createServer(async (req, res) => {
    if (!authorized(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    try {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    }
  });
  http.listen(PORT, "127.0.0.1", () => console.log(`factory-control MCP on 127.0.0.1:${PORT}`));
}
