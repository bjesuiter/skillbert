import * as v from "valibot";
import { issueBody, literalBlock, marker, type SubmissionRecord } from "./submission";

const issueSchema = v.object({
  number: v.number(),
  html_url: v.pipe(v.string(), v.url()),
  body: v.nullable(v.string()),
  pull_request: v.optional(v.unknown()),
});
const issueListSchema = v.array(issueSchema);
const commentSchema = v.object({
  body: v.nullable(v.string()),
  html_url: v.optional(v.string()),
});
const commentListSchema = v.array(commentSchema);
const relatedSchema = v.object({
  total_count: v.optional(v.number()),
  incomplete_results: v.optional(v.boolean()),
  items: v.array(
    v.object({
      number: v.number(),
      title: v.string(),
      body: v.nullable(v.string()),
      state: v.picklist(["open", "closed"]),
      html_url: v.string(),
      pull_request: v.optional(v.object({ merged_at: v.optional(v.nullable(v.string())) })),
    }),
  ),
});

export interface RelatedWork {
  id: string;
  type: "issue" | "pull_request";
  state: "open" | "closed" | "merged";
  title: string;
  url: string;
  text: string;
}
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
      title: record.input.skill ? `Skill feedback: ${record.input.skill}` : "New skill feedback",
      body: issueBody(record),
    });
    return v.parse(issueSchema, await response.json());
  }

  async ensureSummary(issueNumber: number, summary: string, id: string) {
    return this.ensureInformationalComment(
      issueNumber,
      `${id}:summary`,
      "Submission summary",
      summary,
    );
  }

  async relatedWork(skill: string | undefined, original: string, issueNumber: number) {
    // Search with bounded repository-scoped terms that cannot change the query qualifiers.
    const terms = new Set(
      (
        skill
          ?.split("/")
          .filter((part) => part !== "SKILL.md")
          .at(-1) ?? ""
      ).match(/[\w-]{3,}/g) ?? [],
    );
    for (const word of original.toLowerCase().match(/[a-z][a-z-]{4,}/g) ?? []) {
      if (terms.size >= 4) break;
      if (
        ![
          "about",
          "after",
          "before",
          "could",
          "should",
          "skill",
          "their",
          "these",
          "there",
          "which",
          "would",
        ].includes(word)
      )
        terms.add(word);
    }
    const queries = (terms.size ? [...terms].slice(0, 4) : [""]).map((term) =>
      `repo:${this.repository} in:title,body ${term}`.trim(),
    );
    const items = new Map<number, RelatedWork>();
    const coverage = [];
    for (const query of queries) {
      const url = new URL("https://api.github.com/search/issues");
      url.searchParams.set("q", query);
      url.searchParams.set("per_page", "8");
      const response = await this.#request(url.toString());
      const result = v.parse(relatedSchema, await response.json());
      coverage.push({
        query,
        examined: result.items.length,
        total: result.total_count,
        incomplete: result.incomplete_results,
      });
      for (const item of result.items) {
        if (item.number === issueNumber || items.has(item.number)) continue;
        items.set(item.number, {
          id: `github-${item.number}`,
          type: item.pull_request ? "pull_request" : "issue",
          state: item.pull_request?.merged_at ? "merged" : item.state,
          title: item.title,
          url: item.html_url,
          text: item.body?.slice(0, 1600) ?? "",
        });
      }
    }
    return { coverage, truncated: items.size > 16, items: [...items.values()].slice(0, 16) };
  }

  async ensureInformationalComment(
    issueNumber: number,
    key: string,
    heading: string,
    body: string,
  ) {
    const path = `${this.#base}/issues/${issueNumber}/comments`;
    const summaryMarker = marker(key);
    for (let page = 1; ; page++) {
      const response = await this.#request(`${path}?per_page=100&page=${page}`);
      const comments = v.parse(commentListSchema, await response.json());
      const existing = comments.find(
        (comment) => comment.body?.split("\n", 1)[0] === summaryMarker,
      );
      if (existing) return existing.html_url;
      if (comments.length < 100) break;
    }
    const response = await this.#request(path, {
      body: [
        summaryMarker,
        "<!-- skillbert:informational -->",
        `### ${heading}`,
        "",
        "This informational comment does not trigger reviews or decisions.",
        "",
        literalBlock(body),
      ].join("\n"),
    });
    return v.parse(commentSchema, await response.json()).html_url;
  }
}
