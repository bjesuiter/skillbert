import * as v from "valibot";
import { issueBody, literalBlock, marker, type SubmissionRecord } from "./submission";

const issueSchema = v.object({
  number: v.number(),
  html_url: v.pipe(v.string(), v.url()),
  body: v.nullable(v.string()),
  pull_request: v.optional(v.unknown()),
});
const issueListSchema = v.array(issueSchema);
const commentListSchema = v.array(v.object({ body: v.nullable(v.string()) }));
const pullRequestSchema = v.object({
  url: v.pipe(v.string(), v.url()),
  state: v.picklist(["OPEN", "CLOSED", "MERGED"]),
});
const issueActivitySchema = v.object({
  state: v.picklist(["OPEN", "CLOSED"]),
  closedByPullRequestsReferences: v.object({ nodes: v.array(pullRequestSchema) }),
});
const activityResponseSchema = v.object({
  errors: v.optional(v.array(v.unknown()), []),
  data: v.optional(
    v.object({
      repository: v.nullable(v.record(v.string(), v.nullable(issueActivitySchema))),
    }),
  ),
});

export interface IssueActivity {
  issueState: "OPEN" | "CLOSED";
  pullRequests: v.InferOutput<typeof pullRequestSchema>[];
}

class GitHubError extends Error {
  constructor(readonly status: number) {
    super(`GitHub returned HTTP ${status}.`);
  }
}

export class GitHub {
  readonly #base: string;

  constructor(
    private readonly repository: string,
    private readonly token: string,
  ) {
    this.#base = `https://api.github.com/repos/${repository}`;
  }

  async #request(url: string, data?: object): Promise<Response> {
    const response = await fetch(url, {
      method: data ? "POST" : "GET",
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        "User-Agent": "Skillbert",
      },
    });
    if (!response.ok) throw new GitHubError(response.status);
    return response;
  }

  async issueActivity(
    issueNumbers: number[],
    archived: boolean,
  ): Promise<Map<number, IssueActivity | null>> {
    const [owner, name] = this.repository.split("/");
    const issues = issueNumbers.map(
      (number, index) => `
      issue${index}: issue(number: ${number}) {
        state
        closedByPullRequestsReferences(first: 100, includeClosedPrs: $archived) {
          nodes { url state }
        }
      }
    `,
    );
    const response = await this.#request("https://api.github.com/graphql", {
      query: `query($owner: String!, $name: String!, $archived: Boolean!) {
        repository(owner: $owner, name: $name) { ${issues.join("\n")} }
      }`,
      variables: { owner, name, archived },
    });
    const { data, errors } = v.parse(activityResponseSchema, await response.json());
    if (errors.length || !data?.repository) throw new Error("GitHub issue status is unavailable.");
    const repository = data.repository;
    return new Map(
      issueNumbers.map((number, index) => {
        const issue = repository[`issue${index}`];
        if (issue === undefined) throw new Error("GitHub omitted an issue from the response.");
        return [
          number,
          issue && {
            issueState: issue.state,
            pullRequests: issue.closedByPullRequestsReferences.nodes,
          },
        ] as const;
      }),
    );
  }

  async ensureIssue(record: SubmissionRecord, reconcile: boolean) {
    if (reconcile) {
      // Only scan issues created since receipt. The marker is the first line of the issue body.
      const since = new Date(record.createdAt - 60_000).toISOString();
      for (let page = 1; ; page++) {
        const response = await this.#request(
          `${this.#base}/issues?state=all&since=${encodeURIComponent(since)}&per_page=100&page=${page}`,
        );
        const issues = v.parse(issueListSchema, await response.json());
        const existing = issues.find(
          (issue) => !issue.pull_request && issue.body?.split("\n", 1)[0] === marker(record.id),
        );
        if (existing) return existing;
        if (issues.length < 100) break;
      }
    }

    const response = await this.#request(`${this.#base}/issues`, {
      title: `Skill feedback: ${record.input.skill}`,
      body: issueBody(record),
    });
    return v.parse(issueSchema, await response.json());
  }

  async ensureSummary(issueNumber: number, summary: string, id: string) {
    const path = `${this.#base}/issues/${issueNumber}/comments`;
    const summaryMarker = marker(`${id}:summary`);
    for (let page = 1; ; page++) {
      const response = await this.#request(`${path}?per_page=100&page=${page}`);
      const comments = v.parse(commentListSchema, await response.json());
      if (comments.some((comment) => comment.body?.split("\n", 1)[0] === summaryMarker)) return;
      if (comments.length < 100) break;
    }
    await this.#request(path, {
      body: `${summaryMarker}\n### Submission summary\n\n${literalBlock(summary)}`,
    });
  }
}
