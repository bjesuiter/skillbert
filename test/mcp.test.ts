import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  convertV4MiniflareOptions,
  Miniflare,
  Response as FixtureResponse,
  type V4FetchHandler,
} from "miniflare";

function runtime(
  outboundService: V4FetchHandler,
  bindings: Record<string, string> = {},
  resourcePersistencePath?: string,
) {
  return new Miniflare(
    convertV4MiniflareOptions({
      resourcePersistencePath,
      modules: true,
      scriptPath: "dist/index.js",
      compatibilityDate: "2026-12-04",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: {
        INBOX: { className: "Inbox", useSQLite: true },
        PI: { className: "SkillbertPi", useSQLite: true },
      },
      bindings: {
        SKILLS_REPOSITORY: "test/skills",
        SKILLBERT_MCP_TOKEN: "test-mcp-secret",
        GITHUB_TOKEN: "test-github-secret",
        ...bindings,
      },
      outboundService,
    }),
  );
}

async function rpc(worker: Miniflare, method: string, params: object = {}) {
  const response = await fetch(new URL("/mcp", await worker.ready), {
    method: "POST",
    headers: {
      Authorization: "Bearer test-mcp-secret",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(200);
  const event = body.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(event?.slice(6) ?? body);
}

async function call(worker: Miniflare, name: string, args: object) {
  const parsed = await rpc(worker, "tools/call", { name, arguments: args });
  expect(parsed.error).toBeUndefined();
  expect(parsed.result.isError).toBe(false);
  return JSON.parse(parsed.result.content[0].text);
}

const input = {
  repository: "test/skills",
  skill: "integrate",
  installedCommit: "a".repeat(40),
  original: "When I use integrate, it may skip verification.\n\n```\nExample output.\n```",
};

test("MCP returns the issue and preserves the original even without model credentials", async () => {
  const issues: Array<{ title: string; body: string }> = [];
  const worker = runtime(async (request) => {
    if (request.url === "https://api.github.com/graphql") {
      return FixtureResponse.json({
        data: {
          repository: { issue0: { state: "OPEN", closedByPullRequestsReferences: { nodes: [] } } },
        },
      });
    }
    if (
      request.method !== "POST" ||
      request.url !== "https://api.github.com/repos/test/skills/issues"
    ) {
      return new FixtureResponse(null, { status: 404 });
    }
    const posted = (await request.json()) as { title: string; body: string };
    issues.push(posted);
    return FixtureResponse.json({
      number: 12,
      html_url: "https://github.com/test/skills/issues/12",
      body: posted.body,
    });
  });
  try {
    const discovery = await rpc(worker, "tools/list");
    expect(discovery.result.tools).toContainEqual(
      expect.objectContaining({
        name: "submit_skill_change",
        inputSchema: expect.objectContaining({
          type: "object",
          required: ["requestId", "repository", "skill", "installedCommit", "original"],
        }),
      }),
    );
    const invalid = await rpc(worker, "tools/call", {
      name: "submit_skill_change",
      arguments: { ...input, requestId: "00000000-0000-9000-8000-000000000000" },
    });
    expect(invalid.result?.isError === true || invalid.error?.code === -32602).toBe(true);
    expect(issues).toHaveLength(0);

    const requestId = crypto.randomUUID();
    const receipt = await call(worker, "submit_skill_change", { ...input, requestId });
    expect(receipt).toEqual({
      id: requestId,
      status: "queued",
      issueUrl: "https://github.com/test/skills/issues/12",
    });
    const retry = await call(worker, "submit_skill_change", { ...input, requestId });
    expect(retry.issueUrl).toBe(receipt.issueUrl);
    let status = await call(worker, "get_submission", { id: requestId });
    for (let attempt = 0; status.status === "queued" && attempt < 50; attempt++) {
      await Bun.sleep(70);
      status = await call(worker, "get_submission", { id: requestId });
    }
    expect(status.issueUrl).toBe(receipt.issueUrl);
    expect(status.status).toBe("waiting_for_model");
    const inbox = await call(worker, "list_submissions", {});
    expect(inbox.submissions).toMatchObject([{ id: requestId }]);
    expect(issues).toHaveLength(1);
    expect(issues[0].body).toContain(input.original);
    expect(issues[0].body).toContain(input.installedCommit);
    const unauthorized = await fetch(new URL("/mcp", await worker.ready));
    expect(unauthorized.status).toBe(401);
  } finally {
    await worker.dispose();
  }
}, 15_000);

test("the inbox filters closed work before applying the limit and includes it on request", async () => {
  const raisedIssues = [
    { state: "OPEN", pullRequests: [] },
    {
      state: "CLOSED",
      pullRequests: [{ state: "OPEN", url: "https://github.com/test/skills/pull/42" }],
    },
    {
      state: "CLOSED",
      pullRequests: [{ state: "MERGED", url: "https://github.com/test/skills/pull/43" }],
    },
  ];
  let issueNumber = 0;
  const worker = runtime(async (request) => {
    if (
      request.url === "https://api.github.com/repos/test/skills/issues" &&
      request.method === "POST"
    ) {
      const { body } = (await request.json()) as { body: string };
      const number = ++issueNumber;
      return FixtureResponse.json({
        number,
        html_url: `https://github.com/test/skills/issues/${number}`,
        body,
      });
    }
    if (request.url === "https://api.github.com/graphql") {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: { archived: boolean };
      };
      const repository = Object.fromEntries(
        [...query.matchAll(/(issue\d+): issue\(number: (\d+)\)/g)].map(([, alias, number]) => {
          const { state, pullRequests } = raisedIssues[Number(number) - 1];
          return [
            alias,
            {
              state,
              closedByPullRequestsReferences: {
                nodes: pullRequests.filter((pr) => variables.archived || pr.state === "OPEN"),
              },
            },
          ];
        }),
      );
      return FixtureResponse.json({ data: { repository } });
    }
    return new FixtureResponse(null, { status: 404 });
  });
  try {
    const [openIssue, openPullRequest, mergedPullRequest] = await Array.fromAsync(
      raisedIssues,
      async (_, index) => {
        const requestId = `00000000-0000-4000-8000-00000000000${index + 1}`;
        return call(worker, "submit_skill_change", { ...input, requestId });
      },
    );
    const active = await call(worker, "list_submissions", { limit: 2 });
    expect(active.submissions).toMatchObject([
      { id: openPullRequest.id, issueState: "CLOSED", pullRequests: [{ state: "OPEN" }] },
      { id: openIssue.id, issueState: "OPEN" },
    ]);
    const includingArchived = await call(worker, "list_submissions", { archived: true });
    expect(includingArchived.submissions).toMatchObject([
      { id: mergedPullRequest.id, issueState: "CLOSED", pullRequests: [{ state: "MERGED" }] },
      { id: openPullRequest.id },
      { id: openIssue.id },
    ]);
  } finally {
    await worker.dispose();
  }
}, 15_000);

test("an accepted submission is still visible after restart during a GitHub outage", async () => {
  const persistencePath = await mkdtemp(join(tmpdir(), "skillbert-"));
  const outage = () => new FixtureResponse(null, { status: 503 });
  let worker = runtime(outage, {}, persistencePath);
  try {
    const requestId = crypto.randomUUID();
    const receipt = await call(worker, "submit_skill_change", { ...input, requestId });
    expect(receipt).toMatchObject({ id: requestId, status: "waiting_for_github" });
    expect(receipt.issueUrl).toBeUndefined();
    await worker.dispose();
    worker = runtime(outage, {}, persistencePath);
    const saved = await call(worker, "get_submission", { id: requestId });
    expect(saved).toMatchObject({ id: requestId, status: "waiting_for_github", input });
    expect((await call(worker, "list_submissions", {})).submissions).toMatchObject([
      { id: requestId, status: "waiting_for_github" },
    ]);
  } finally {
    await worker.dispose();
    await rm(persistencePath, { recursive: true, force: true });
  }
}, 15_000);

test("Pi Durable summarizes a submission through Radius in the Worker runtime", async () => {
  const summary = "The submission reports that integrate may skip verification.";
  const comments: Array<{ body: string }> = [];
  const worker = runtime(
    async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "api.github.com" && url.pathname === "/repos/test/skills/issues") {
        const posted = (await request.json()) as { body: string };
        return FixtureResponse.json({
          number: 12,
          html_url: "https://github.com/test/skills/issues/12",
          body: posted.body,
        });
      }
      if (
        url.hostname === "api.github.com" &&
        url.pathname === "/repos/test/skills/issues/12/comments"
      ) {
        if (request.method === "GET") return FixtureResponse.json(comments);
        const posted = (await request.json()) as { body: string };
        comments.push(posted);
        return FixtureResponse.json(posted, { status: 201 });
      }
      if (
        url.hostname !== "radius.pi.dev" ||
        request.method !== "POST" ||
        url.pathname !== "/v1/messages"
      ) {
        return new FixtureResponse(null, { status: 404 });
      }
      const body = (await request.json()) as { model: string };
      if (
        request.headers.get("Authorization") !== "Bearer test-radius-key" ||
        body.model !== "cheap"
      ) {
        return new FixtureResponse(null, { status: 400 });
      }
      const events = [
        { type: "text_start", contentIndex: 0 },
        { type: "text_end", contentIndex: 0, content: summary },
        {
          type: "done",
          reason: "stop",
          usage: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 110,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      ];
      return new FixtureResponse(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        {
          headers: { "Content-Type": "text/event-stream" },
        },
      );
    },
    {
      RADIUS_API_KEY: "test-radius-key",
    },
  );
  try {
    const requestId = crypto.randomUUID();
    await call(worker, "submit_skill_change", { ...input, requestId });
    let outcome = await call(worker, "get_submission", { id: requestId });
    for (let attempt = 0; outcome.status !== "ready_for_triage" && attempt < 50; attempt++) {
      await Bun.sleep(70);
      outcome = await call(worker, "get_submission", { id: requestId });
    }
    expect(outcome).toMatchObject({ status: "ready_for_triage", summary });
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain(summary);
  } finally {
    await worker.dispose();
  }
}, 15_000);
