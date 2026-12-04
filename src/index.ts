import { McpServer } from "@modelcontextprotocol/server";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { createMcpHandler } from "agents/mcp/server";
import { timingSafeEqual } from "node:crypto";
import * as v from "valibot";
import type { SkillbertEnv } from "./env";
import { repositoryName, submissionId, submissionInput } from "./submission";

export { Inbox } from "./inbox";
export { SkillbertPi } from "./pi";

function result(value: object, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    isError,
  };
}

function authorized(header: string | null, secret: string | undefined) {
  if (!header?.startsWith("Bearer ") || !secret) return false;
  const encoder = new TextEncoder();
  const actual = encoder.encode(header.slice(7));
  const expected = encoder.encode(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!authorized(request.headers.get("Authorization"), env.SKILLBERT_MCP_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const configuredRepository = v.safeParse(repositoryName, env.SKILLS_REPOSITORY);
    if (!configuredRepository.success) {
      return new Response("Skills repository is not configured", { status: 503 });
    }
    const repository = configuredRepository.output.toLowerCase();
    const inbox = env.INBOX.getByName(repository);
    return createMcpHandler(
      () => {
        const server = new McpServer({ name: "skillbert", version: "0.1.0" });
        server.registerTool(
          "submit_skill_change",
          {
            description:
              "Save an idea for a new or existing skill and create a GitHub issue. The original text is quoted verbatim.",
            inputSchema: toStandardJsonSchema(submissionInput),
          },
          async (input) => {
            if (input.repository.toLowerCase() !== repository) {
              return result(
                { error: "This repository is outside the configured skills inbox." },
                true,
              );
            }
            try {
              const saved = await inbox.submit({ ...input, repository });
              return result({
                id: saved.id,
                status: saved.status,
                issueUrl: saved.issueUrl,
                reason: saved.reason,
              });
            } catch {
              return result(
                { error: "Submission could not be acknowledged. Retry with the same request ID." },
                true,
              );
            }
          },
        );
        server.registerTool(
          "get_submission",
          {
            description: "Get the current status of a Skillbert submission.",
            inputSchema: toStandardJsonSchema(v.object({ id: submissionId })),
            annotations: { readOnlyHint: true },
          },
          async ({ id }) => {
            const submission = await inbox.getSubmission(id);
            return submission
              ? result(submission)
              : result({ error: "Submission not found." }, true);
          },
        );
        server.registerTool(
          "get_submission_trace",
          {
            description:
              "Read a chronological page of trace events, decisions, and the saved plan for a Skillbert submission.",
            inputSchema: toStandardJsonSchema(
              v.object({
                id: submissionId,
                cursor: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0)), 0),
              }),
            ),
            annotations: { readOnlyHint: true },
          },
          async ({ id, cursor }) => {
            const trace = await inbox.getTrace(id, cursor);
            return trace ? result(trace) : result({ error: "Submission not found." }, true);
          },
        );
        server.registerTool(
          "list_submissions",
          {
            description:
              "List recent submissions with an open GitHub issue or linked pull request, including ideas awaiting issue creation. Set archived to true to include closed work.",
            inputSchema: toStandardJsonSchema(
              v.object({
                limit: v.optional(
                  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)),
                  20,
                ),
                archived: v.optional(v.boolean(), false),
              }),
            ),
            annotations: { readOnlyHint: true },
          },
          async ({ limit, archived }) => {
            try {
              return result({ submissions: await inbox.listSubmissions(limit, archived) });
            } catch {
              return result({ error: "Could not read the inbox and current GitHub status." }, true);
            }
          },
        );
        return server;
      },
      { corsOptions: false },
    )(request, env, ctx);
  },
} satisfies ExportedHandler<SkillbertEnv>;
