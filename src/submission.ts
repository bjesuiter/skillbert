import * as v from "valibot";

export const repositoryName = v.pipe(v.string(), v.regex(/^[\w.-]+\/[\w.-]+$/));
export const submissionId = v.pipe(
  v.string(),
  v.uuid(),
  // Match RFC UUID versions and variants, including the nil and max UUIDs.
  v.regex(
    /^(?:[\dA-Fa-f]{8}-[\dA-Fa-f]{4}-[1-8][\dA-Fa-f]{3}-[89ABab][\dA-Fa-f]{3}-[\dA-Fa-f]{12}|0{8}(?:-0{4}){3}-0{12}|[Ff]{8}(?:-[Ff]{4}){3}-[Ff]{12})$/,
  ),
);
export const submissionInput = v.object({
  requestId: v.pipe(
    submissionId,
    v.description("Reuse this UUID when retrying the same submission."),
  ),
  repository: repositoryName,
  skill: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200), v.regex(/^[^\r\n]+$/))),
  installedCommit: v.pipe(v.string(), v.regex(/^[\dA-Fa-f]{40}$/)),
  original: v.pipe(v.string(), v.minLength(1), v.maxLength(16_000), v.regex(/\S/)),
});

export type SubmissionInput = v.InferOutput<typeof submissionInput>;
export type SubmissionStatus =
  | "waiting_for_github"
  | "queued"
  | "waiting_for_model"
  | "publishing_summary"
  | "ready_for_triage"
  | "triaging"
  | "needs_clarification"
  | "triage_complete"
  | "plan_ready";

export interface SubmissionRecord {
  id: string;
  input: SubmissionInput;
  status: SubmissionStatus;
  createdAt: number;
  updatedAt: number;
  retryAt: number | null;
  modelAttempt: number;
  issueNumber?: number;
  issueUrl?: string;
  reason?: string;
  summary?: string;
}

export function marker(id: string) {
  return `<!-- skillbert:${id} -->`;
}

export function issueBody(record: SubmissionRecord) {
  return [
    marker(record.id),
    `**Repository:** ${record.input.repository}`,
    ...(record.input.skill ? [`**Skill:** ${escapeInline(record.input.skill)}`] : []),
    `**Installed commit:** \`${record.input.installedCommit}\``,
    "",
    "### Original submission",
    "",
    literalBlock(record.input.original),
  ].join("\n");
}

export function literalBlock(value: string) {
  // A fence longer than any run in the text keeps it inert in GitHub Markdown.
  const longest = Math.max(2, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${value}\n${fence}`;
}

function escapeInline(value: string) {
  return value.replace(/[&<>"'@\\`*_{}[\]#|!~]/g, (character) => `&#${character.charCodeAt(0)};`);
}
