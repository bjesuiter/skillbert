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
          required: ["requestId", "repository", "installedCommit", "original"],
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

test("the triage pipeline saves a restartable plan before publishing the plan summary", async () => {
  const persistencePath = await mkdtemp(join(tmpdir(), "skillbert-triage-"));
  const baseSha = "b".repeat(40);
  const skillPath = "skills/integrate/SKILL.md";
  const comments: Array<{ body: string; html_url: string }> = [];
  const calls: string[] = [];
  const planSummaryStarted = Promise.withResolvers<void>();
  const planSummaryAllowed = Promise.withResolvers<void>();
  const mock: V4FetchHandler = async (request) => {
    const url = new URL(request.url);
    const method = request.method;
    calls.push(`${method} ${url.hostname}${url.pathname}`);
    if (url.hostname === "api.github.com") {
      if (url.pathname === "/repos/test/skills/issues" && method === "POST") {
        const { body } = (await request.json()) as { body: string };
        return FixtureResponse.json({
          number: 12,
          html_url: "https://github.com/test/skills/issues/12",
          body,
        });
      }
      if (url.pathname === "/repos/test/skills/issues/12/comments") {
        if (method === "GET") return FixtureResponse.json(comments);
        const { body } = (await request.json()) as { body: string };
        const comment = {
          body,
          html_url: `https://github.com/test/skills/issues/12#issuecomment-${comments.length + 1}`,
        };
        comments.push(comment);
        return FixtureResponse.json(comment, { status: 201 });
      }
      if (url.pathname === "/search/issues")
        return FixtureResponse.json({
          items: [
            {
              number: 13,
              title: "Optional verification of integrate",
              body: "Existing ideas for integrate.",
              html_url: "https://github.com/test/skills/issues/13",
              state: "open",
            },
          ],
        });
    }
    if (url.hostname === "app.daytona.io") {
      if (method === "GET") return new FixtureResponse(null, { status: 404 });
      if (url.pathname === "/api/sandbox") {
        const config = (await request.json()) as { autoDeleteInterval: number };
        expect(config.autoDeleteInterval).toBe(-1);
        return FixtureResponse.json({ id: "sandbox-1", state: "started" });
      }
      if (url.pathname === "/api/sandbox/sandbox-1/stop")
        return new FixtureResponse(null, { status: 204 });
    }
    if (
      url.hostname === "proxy.app.daytona.io" &&
      url.pathname === "/toolbox/sandbox-1/process/execute"
    ) {
      return FixtureResponse.json({
        exitCode: 0,
        result: JSON.stringify({
          baseSha,
          installedSha: input.installedCommit,
          files: [
            {
              path: skillPath,
              blobSha: "c".repeat(40),
              source:
                "---\nname: integrate\ndescription: Land a branch\n---\nMerge the reviewed branch.",
            },
          ],
          changes: "+Merge the reviewed branch.",
          changesTruncated: false,
        }),
      });
    }
    if (url.hostname === "radius.pi.dev" && url.pathname === "/v1/decision") {
      const body = (await request.json()) as {
        model: string;
        context: { questions: Record<string, unknown> };
      };
      expect(body.model).toBe("clef-flash");
      return FixtureResponse.json({
        answers: Object.hasOwn(body.context.questions, "placement")
          ? {
              placement: {
                type: "choice",
                choice: "skill-1",
                probabilities: { "skill-1": 0.9, create_new_skill: 0.08, no_work_needed: 0.02 },
                confidence: 0.92,
              },
            }
          : { "github-13": { type: "bool", probability: 0.8, confidence: 0.9 } },
      });
    }
    if (url.hostname === "radius.pi.dev" && url.pathname === "/v1/messages") {
      const body = (await request.json()) as { model: string; context: object };
      const prompt = JSON.stringify(body.context);
      let output: unknown;
      if (prompt.includes("input skill")) {
        expect(body.model).toBe("deepseek-v4.1-flash");
        output = [
          {
            id: "skill-1",
            trigger: null,
            outcome: "Merge the reviewed branch.",
            exclusion: null,
            quotes: ["Merge the reviewed branch."],
          },
        ];
      } else if (prompt.includes("Select only relevant")) {
        expect(body.model).toBe("deepseek-v4.1-flash");
        output = { relevantChanges: [`${skillPath} describes merging the reviewed branch.`] };
      } else if (prompt.includes("Review the Clef Flash")) {
        expect(body.model).toBe("gemini-4-neon");
        output = {
          action: "proceed",
          reason: "Verification belongs in the existing merge workflow.",
          evidence: [skillPath],
        };
      } else if (prompt.includes("Plan the change")) {
        expect(body.model).toBe("gemini-4-neon");
        output = {
          type: "plan",
          goal: "Verify before merging.",
          files: [{ path: skillPath, change: "Add a verification step." }],
          verification: ["check:skills"],
        };
      } else if (prompt.includes("Summarize this saved implementation plan")) {
        expect(body.model).toBe("deepseek-v4.1-flash");
        planSummaryStarted.resolve();
        await planSummaryAllowed.promise;
        output = "Add a verification step to integrate and run the skill check.";
      } else {
        expect(body.model).toBe("cheap");
        output = "The submission reports that integrate may skip verification.";
      }
      const result = typeof output === "string" ? output : JSON.stringify(output);
      const events = [
        { type: "text_start", contentIndex: 0 },
        { type: "text_end", contentIndex: 0, content: result },
        {
          type: "done",
          reason: "stop",
          usage: {
            input: 100,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 200,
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
    }
    return new FixtureResponse(null, { status: 404 });
  };
  const bindings = { RADIUS_API_KEY: "test-radius-key", DAYTONA_API_KEY: "test-daytona-key" };
  let worker = runtime(mock, bindings, persistencePath);
  try {
    const requestId = crypto.randomUUID();
    await call(worker, "submit_skill_change", { ...input, requestId });
    const tracePages = async () => {
      const trace = await call(worker, "get_submission_trace", { id: requestId });
      const events: Array<{ stage: string; phase: string }> = [...trace.events];
      let cursor = trace.nextCursor;
      while (cursor !== undefined) {
        const next = await call(worker, "get_submission_trace", { id: requestId, cursor });
        expect(next.nextCursor).not.toBe(cursor);
        events.push(...next.events);
        cursor = next.nextCursor;
      }
      return { status: trace.status, plan: trace.plan, events };
    };
    await Promise.race([
      planSummaryStarted.promise,
      Bun.sleep(4_000).then(async () => {
        const status = await call(worker, "get_submission", { id: requestId });
        const trace = await tracePages();
        throw new Error(
          `The plan summary did not start: ${JSON.stringify({ calls, status, trace })}`,
        );
      }),
    ]);
    const checkpoint = await call(worker, "get_submission", { id: requestId });
    expect(checkpoint).toMatchObject({
      status: "plan_ready",
      stage: "summarize_plan",
      plan: { baseSha, sandboxId: "sandbox-1", plan: { files: [{ path: skillPath }] } },
    });
    expect(comments).toHaveLength(2);
    planSummaryAllowed.resolve();

    for (let attempt = 0; comments.length < 3 && attempt < 50; attempt++) await Bun.sleep(70);
    expect(comments).toHaveLength(3);
    expect(comments[2].body).toContain("<!-- skillbert:informational -->");
    expect(comments[2].body).toContain("does not trigger reviews or decisions");
    expect(comments[2].body).toContain(
      "Add a verification step to integrate and run the skill check.",
    );
    const trace = await tracePages();
    expect(
      trace.events.filter((event) => event.phase === "completed").map((event) => event.stage),
    ).toEqual(
      expect.arrayContaining([
        "repository_evidence",
        "filter_related_work",
        "placement",
        "interpretation",
        "plan_checkpoint",
      ]),
    );
    expect(JSON.stringify(trace)).not.toContain("test-daytona-key");
    expect(JSON.stringify(trace)).not.toContain("test-radius-key");

    await worker.dispose();
    worker = runtime(mock, bindings, persistencePath);
    expect(await call(worker, "get_submission", { id: requestId })).toMatchObject({
      status: "plan_ready",
      plan: { planId: checkpoint.plan.planId, baseSha, sandboxId: "sandbox-1" },
    });
    expect(calls.filter((entry) => entry.includes("/process/execute"))).toHaveLength(1);
    expect(comments).toHaveLength(3);
  } finally {
    planSummaryAllowed.resolve();
    await worker.dispose();
    await rm(persistencePath, { recursive: true, force: true });
  }
}, 15_000);
