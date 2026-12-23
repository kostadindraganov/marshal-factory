import { z } from "zod";

// Codex as the second-model reviewer: Claude Code writes the PR, Codex reviews the diff at the
// exact head. Pure helpers here; runner/codex-review.ts runs Codex and posts the result.
// Medium/high findings go back to the writing agent through the existing request_changes path,
// at most MAX_CODEX_ROUNDS times per job attempt; after that the PR is handed to the owner.

export const MAX_CODEX_ROUNDS = 2;
export const CODEX_REVIEW_MARKER = "<!-- marshal-factory:codex-review -->";
export const DIFF_LIMIT = 120_000;

export const codexFindingSchema = z.object({
  severity: z.enum(["high", "medium", "low"]),
  title: z.string().min(1).max(300),
  detail: z.string().max(2000).default(""),
  path: z.string().max(500).optional(),
  line: z.number().int().positive().optional(),
});
export type CodexFinding = z.infer<typeof codexFindingSchema>;

export const codexReviewSchema = z.object({
  headSha: z.string(),
  round: z.number().int().positive(),
  state: z.enum(["pending", "clean", "findings", "failed", "handover"]),
  findings: z.array(codexFindingSchema),
  at: z.string(),
  error: z.string().max(1000).optional(),
});
export type CodexReviewRecord = z.infer<typeof codexReviewSchema>;

/** Findings that block a merge and go back to the writer; low findings are advisory only. */
export const blockingFindings = (record: Pick<CodexReviewRecord, "findings">): CodexFinding[] =>
  record.findings.filter((f) => f.severity !== "low");

/** The round a review of `headSha` is: the same head keeps its round, a new head is the next. */
export function roundFor(previous: CodexReviewRecord | null | undefined, headSha: string): number {
  if (!previous) return 1;
  return previous.headSha === headSha ? previous.round : previous.round + 1;
}

/** What a finished review means: nothing, back to the writer, or over to the owner. */
export function reviewAction(record: CodexReviewRecord): "none" | "request_changes" | "handover" {
  if (record.state === "clean" || record.state === "pending") return "none";
  if (record.state === "failed" || record.state === "handover") return "handover";
  if (blockingFindings(record).length === 0) return "none";
  return record.round <= MAX_CODEX_ROUNDS ? "request_changes" : "handover";
}

/** Parses Codex's answer: a JSON object {"findings":[...]} , fenced or bare, possibly with prose around it. */
export function parseCodexFindings(text: string): CodexFinding[] {
  const candidates: string[] = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/g) ?? [];
  for (const block of fenced) candidates.push(block.replace(/```(?:json)?|```/g, ""));
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  candidates.push(text);
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate.trim());
      const list = Array.isArray(parsed) ? parsed : (parsed as { findings?: unknown })?.findings;
      const findings = z.array(codexFindingSchema).max(20).safeParse(list);
      if (findings.success) return findings.data;
    } catch {
      // Not this candidate; try the next shape.
    }
  }
  throw new Error("Codex review did not return parseable findings JSON");
}

export function reviewPrompt({ prUrl, headSha, diff }: { prUrl: string; headSha: string; diff: string }): string {
  const clipped = diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n[diff truncated at ${DIFF_LIMIT} characters]` : diff;
  return [
    "You are an independent code reviewer. Another model wrote this pull request; you did not.",
    `Pull request: ${prUrl} at commit ${headSha}.`,
    "Review only the diff below. Look for real defects: correctness bugs, broken edge cases, security holes,",
    "data loss, and changes that do not do what the PR claims. Do not report style preferences.",
    "Severity: high = would break production or lose data; medium = a real bug or missing case;",
    "low = minor, advisory. If the diff is clean, return an empty findings list.",
    'Answer with ONLY a JSON object, no prose: {"findings":[{"severity":"high|medium|low","title":"short","detail":"why it is wrong and what to change","path":"file","line":1}]}',
    "Omit path/line when not applicable.",
    "",
    "DIFF:",
    clipped,
  ].join("\n");
}

const findingLine = (f: CodexFinding) =>
  `- **${f.severity}** ${f.title}${f.path ? ` (${f.path}${f.line ? `:${f.line}` : ""})` : ""}${f.detail ? ` — ${f.detail}` : ""}`;

/** The one PR comment the reviewer keeps up to date, marker included for upsertComment. */
export function reviewCommentBody(record: CodexReviewRecord): string {
  const head = record.headSha.slice(0, 7);
  const lines = [CODEX_REVIEW_MARKER, `## Codex review · round ${record.round} · \`${head}\``, ""];
  if (record.state === "clean" || (record.state === "findings" && record.findings.length === 0)) {
    lines.push("No findings. The diff looks clean to the second model.");
  } else if (record.state === "failed") {
    lines.push(`The review could not run: ${record.error ?? "unknown error"}. Handed to the owner.`);
  } else {
    lines.push(...record.findings.map(findingLine), "");
    lines.push(
      reviewAction(record) === "request_changes"
        ? "Sent back to the writing agent to fix."
        : `Still open after ${MAX_CODEX_ROUNDS} fix rounds; handed to the owner.`,
    );
  }
  return lines.join("\n");
}

/** The feedback text the writing agent receives through request_changes. */
export function feedbackBody(record: CodexReviewRecord): string {
  return [
    `Codex (the second-model reviewer) reviewed ${record.headSha.slice(0, 7)} and found:`,
    "",
    ...blockingFindings(record).map(findingLine),
    "",
    "Fix these on the same branch and PR, then report the PR again with a fresh assessment.",
  ].join("\n");
}
