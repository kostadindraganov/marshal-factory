// Kaneo REST client (self-hosted board at dashboard.kokimoto.net).
// Auth: Authorization: Bearer <api key>. Paths verified against /api/openapi.

export type KaneoLabel = { id: string; name: string; color?: string };
export type KaneoTask = {
  id: string;
  number?: number;
  title: string;
  description?: string | null;
  status: string;
  projectId?: string;
  labels?: KaneoLabel[];
  createdAt?: string;
};
export type KaneoComment = { id: string; taskId: string; content: string; createdAt: string; userId?: string };

export class KaneoError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type KaneoOptions = { baseUrl: string; apiKey: string; fetch?: typeof fetch };

export function kaneoClient({ baseUrl, apiKey, fetch: fetchImpl = fetch }: KaneoOptions) {
  const base = baseUrl.replace(/\/$/, "");
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!apiKey) throw new Error("KANEO_API_KEY is not set; the factory cannot reach the Kaneo board");
    const res = await fetchImpl(`${base}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new KaneoError(`Kaneo ${method} ${path} answered ${res.status}`, res.status);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }
  return {
    /** All tasks of a project grouped by column; flattened here. Paginates to the API max. */
    async listTasks(projectId: string, status?: string): Promise<KaneoTask[]> {
      const out: KaneoTask[] = [];
      for (let page = 1; page <= 20; page++) {
        const q = new URLSearchParams({ limit: "100", page: String(page) });
        if (status) q.set("status", status);
        const data = await call<{ data?: { columns?: { tasks?: KaneoTask[] }[] }; columns?: { tasks?: KaneoTask[] }[] }>(
          "GET",
          `/task/tasks/${projectId}?${q}`,
        );
        const columns = data.data?.columns ?? data.columns ?? [];
        const tasks = columns.flatMap((c) => c.tasks ?? []);
        out.push(...tasks);
        if (tasks.length < 100) break;
      }
      return out;
    },
    async getTask(taskId: string): Promise<KaneoTask> {
      return call<KaneoTask>("GET", `/task/${taskId}`);
    },
    async createTask(projectId: string, draft: { title: string; description: string; status: string }): Promise<KaneoTask> {
      return call<KaneoTask>("POST", `/task/${projectId}`, { ...draft, priority: "no-priority" });
    },
    async setStatus(taskId: string, status: string): Promise<void> {
      await call("PUT", `/task/status/${taskId}`, { status });
    },
    async comments(taskId: string): Promise<KaneoComment[]> {
      const data = await call<KaneoComment[] | { data?: KaneoComment[] }>("GET", `/comment/${taskId}`);
      return Array.isArray(data) ? data : (data.data ?? []);
    },
    async comment(taskId: string, content: string): Promise<KaneoComment> {
      return call<KaneoComment>("POST", `/comment/${taskId}`, { content: content.slice(0, 10_000) });
    },
    async workspaceLabels(workspaceId: string): Promise<KaneoLabel[]> {
      const data = await call<KaneoLabel[] | { data?: KaneoLabel[] }>("GET", `/label/workspace/${workspaceId}`);
      return Array.isArray(data) ? data : (data.data ?? []);
    },
    async createLabel(workspaceId: string, name: string): Promise<KaneoLabel> {
      return call<KaneoLabel>("POST", "/label", { name, color: "#5e6ad2", workspaceId });
    },
    async attachLabel(labelId: string, taskId: string): Promise<void> {
      await call("PUT", `/label/${labelId}/task`, { taskId });
    },
    /** Detach takes the per-task label instance id from task.labels[], not the workspace label id. */
    async detachLabel(instanceId: string): Promise<void> {
      await call("DELETE", `/label/${instanceId}/task`);
    },
  };
}
export type KaneoClient = ReturnType<typeof kaneoClient>;
