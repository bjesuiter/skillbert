import * as v from "valibot";
import type { SubmissionInput } from "./submission";

const BASE = "https://app.daytona.io/api/sandbox";
const TIMEOUT = 45_000;
const sha = v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/i));
export const repositoryEvidence = v.object({
  baseSha: sha,
  installedSha: v.nullable(sha),
  files: v.array(v.object({ path: v.string(), blobSha: sha, source: v.string() })),
  changes: v.string(),
  changesTruncated: v.boolean(),
});
export type RepositoryEvidence = v.InferOutput<typeof repositoryEvidence>;
const sandboxSchema = v.object({ id: v.string(), state: v.string() });
type Sandbox = v.InferOutput<typeof sandboxSchema>;

class DaytonaError extends Error {
  constructor(readonly status: number) {
    super(`Daytona returned HTTP ${status}.`);
  }
}

// The agent cannot emit shell commands. This fixed program reads the precise Git trees.
function gitReadCommand(input: SubmissionInput) {
  const script = `
    import { execFileSync } from "node:child_process";
    import { existsSync } from "node:fs";
    const { remote, installedCommit } = ${JSON.stringify({
      remote: `https://github.com/${input.repository}.git`,
      installedCommit: input.installedCommit,
    })};
    const dir = "skillbert-workspace";
    const exec = (args, cwd) => execFileSync("git", args, {
      cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"]
    });
    const git = (...args) => exec(args, dir);
    if (!existsSync(dir + "/.git")) exec(["clone", "--no-checkout", remote, dir]);
    if (git("remote", "get-url", "origin").trim() !== remote) throw new Error("Unexpected origin");
    git("fetch", "--quiet", "origin", "HEAD");
    const baseSha = git("rev-parse", "FETCH_HEAD").trim();
    git("checkout", "--quiet", "--detach", baseSha);
    let installedSha = null;
    try {
      installedSha = git("rev-parse", "--verify", installedCommit + "^{commit}").trim();
    } catch {
      try {
        git("fetch", "--quiet", "origin", installedCommit);
        installedSha = git("rev-parse", "--verify", installedCommit + "^{commit}").trim();
      } catch {
        // The installed revision may no longer be reachable.
      }
    }
    const files = [];
    let sourceLength = 0;
    for (const entry of git("ls-tree", "-r", "-z", baseSha).split("\\0")) {
      const match = /^(100644|100755) blob ([a-f0-9]{40})\\t(.+)$/s.exec(entry);
      if (!match || !/(^|\\/)SKILL\\.md$/.test(match[3])) continue;
      const [, , blobSha, path] = match;
      const source = git("cat-file", "blob", blobSha);
      sourceLength += source.length;
      if (sourceLength > 600000 || files.length >= 100) throw new Error("Skill catalog exceeds the evidence limit");
      files.push({ path, blobSha, source });
    }
    if (!files.length) throw new Error("No skill files found");
    const changePaths = ["--", ":(glob)**/SKILL.md", "SKILL.md"];
    const changes = installedSha
      ? git("diff", "--no-ext-diff", "--no-color", "--no-textconv", "--find-renames", installedSha, baseSha, ...changePaths)
      : "";
    console.log(JSON.stringify({ baseSha, installedSha, files, changes: changes.slice(0, 100000), changesTruncated: changes.length > 100000 }));
  `;
  return "bun -e '" + script.replaceAll("'", "'\\''") + "'";
}

export class Daytona {
  constructor(
    private readonly apiKey: string,
    private readonly snapshot?: string,
  ) {}

  async #request(url: string, method = "GET", data?: object) {
    const response = await fetch(url, {
      method,
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: "manual",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!response.ok) throw new DaytonaError(response.status);
    return response;
  }

  async #sandbox(name: string) {
    try {
      return v.parse(sandboxSchema, await (await this.#request(`${BASE}/${name}`)).json());
    } catch (error) {
      if (!(error instanceof DaytonaError) || error.status !== 404) throw error;
      const result = await this.#request(BASE, "POST", {
        name,
        snapshot: this.snapshot,
        autoDeleteInterval: -1,
        autoStopInterval: 5,
      });
      return v.parse(sandboxSchema, await result.json());
    }
  }

  async #start(sandbox: Sandbox) {
    const url = `${BASE}/${encodeURIComponent(sandbox.id)}`;
    const deadline = Date.now() + TIMEOUT;
    let state = sandbox.state;
    while (state !== "started") {
      if (state === "stopped" || state === "archived") {
        await this.#request(`${url}/start`, "POST");
      } else if (
        ![
          "creating",
          "starting",
          "restoring",
          "building",
          "pending-build",
          "stopping",
          "archiving",
        ].includes(state)
      ) {
        throw new Error("The Daytona sandbox is unavailable.");
      }
      if (Date.now() >= deadline) throw new Error("The Daytona sandbox is still starting.");
      await new Promise((resolve) => setTimeout(resolve, 750));
      state = v.parse(sandboxSchema, await (await this.#request(url)).json()).state;
    }
  }

  async evidence(input: SubmissionInput) {
    const scope = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.repository));
    const prefix = Array.from(new Uint8Array(scope).slice(0, 5), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const name = `skillbert-${prefix}-${input.requestId.toLowerCase()}`;
    const sandbox = await this.#sandbox(name);
    await this.#start(sandbox);
    let repository: RepositoryEvidence;
    let stopRequested: boolean;
    try {
      const response = await this.#request(
        `https://proxy.app.daytona.io/toolbox/${encodeURIComponent(sandbox.id)}/process/execute`,
        "POST",
        { command: gitReadCommand(input), timeout: 35 },
      );
      const output = v.parse(
        v.object({ result: v.string(), exitCode: v.number() }),
        await response.json(),
      );
      if (output.exitCode !== 0) throw new Error("The Daytona Git evidence command failed.");
      repository = v.parse(repositoryEvidence, JSON.parse(output.result));
    } finally {
      stopRequested = await this.#request(
        `${BASE}/${encodeURIComponent(sandbox.id)}/stop`,
        "POST",
      ).then(
        () => true,
        () => false,
      );
    }
    return { sandboxId: sandbox.id, repository, stopRequested };
  }
}
