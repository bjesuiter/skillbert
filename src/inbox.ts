import { DurableObject } from "cloudflare:workers";
import type { SkillbertEnv } from "./env";
import { GitHub, type IssueActivity } from "./github";
import type { SubmissionInput, SubmissionRecord } from "./submission";

const GITHUB_RETRY_MS = 60_000;
const MODEL_RETRY_MS = 5 * 60_000;

export class Inbox extends DurableObject<SkillbertEnv> {
  readonly #active = new Map<string, Promise<SubmissionRecord>>();
  #alarmWrites: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: SkillbertEnv) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        retry_at INTEGER,
        record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS submissions_due ON submissions (retry_at);
      CREATE INDEX IF NOT EXISTS submissions_newest ON submissions (created_at DESC, id DESC);
    `);
  }

  getSubmission(id: string) {
    const row = this.ctx.storage.sql
      .exec<{ record: string }>("SELECT record FROM submissions WHERE id = ?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.record) as SubmissionRecord) : null;
  }

  async listSubmissions(
    limit: number,
    archived: boolean,
  ): Promise<Array<SubmissionRecord & Partial<IssueActivity>>> {
    const submissions: Array<SubmissionRecord & Partial<IssueActivity>> = [];
    let before: Pick<SubmissionRecord, "createdAt" | "id"> = {
      createdAt: Number.MAX_SAFE_INTEGER,
      id: "",
    };
    while (submissions.length < limit) {
      const batch = this.ctx.storage.sql
        .exec<{ record: string }>(
          `SELECT record FROM submissions WHERE (created_at, id) < (?, ?)
           ORDER BY created_at DESC, id DESC LIMIT ?`,
          before.createdAt,
          before.id,
          archived ? Math.min(20, limit - submissions.length) : 20,
        )
        .toArray()
        .map((row) => JSON.parse(row.record) as SubmissionRecord);
      if (!batch.length) break;

      const issueNumbers = batch.flatMap(({ issueNumber }) =>
        issueNumber === undefined ? [] : [issueNumber],
      );
      const token = this.env.GITHUB_TOKEN;
      if (issueNumbers.length && !token) throw new Error("GitHub access is unavailable.");
      const activity =
        issueNumbers.length && token
          ? await new GitHub(batch[0].input.repository, token).issueActivity(issueNumbers, archived)
          : undefined;
      for (const submission of batch) {
        if (submission.issueNumber === undefined) {
          submissions.push(submission);
          continue;
        }
        const issue = activity?.get(submission.issueNumber);
        if (
          archived ||
          issue?.issueState === "OPEN" ||
          issue?.pullRequests.some((pr) => pr.state === "OPEN")
        ) {
          submissions.push({ ...submission, ...issue });
        }
      }
      before = batch[batch.length - 1];
    }
    return submissions.slice(0, limit);
  }

  async submit(input: SubmissionInput) {
    const id = input.requestId;
    const existing = this.getSubmission(id);
    if (existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) {
        throw new Error("This request ID belongs to another submission.");
      }
      const active = this.#active.get(id);
      if (active) return active;
      if (existing.retryAt !== null) await this.#schedule();
      return existing;
    }

    const now = Date.now();
    const record: SubmissionRecord = {
      id,
      input,
      status: "waiting_for_github",
      createdAt: now,
      updatedAt: now,
      retryAt: null,
      modelAttempt: 0,
    };
    return this.#process(record, false);
  }

  async alarm() {
    const next = this.ctx.storage.sql
      .exec<{ record: string }>(
        "SELECT record FROM submissions WHERE retry_at <= ? ORDER BY retry_at LIMIT 1",
        Date.now(),
      )
      .toArray()[0];
    if (next) await this.#process(JSON.parse(next.record) as SubmissionRecord, true);
    await this.#schedule();
  }

  #save(record: SubmissionRecord) {
    record.updatedAt = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO submissions (id, created_at, retry_at, record) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET retry_at = excluded.retry_at, record = excluded.record`,
      record.id,
      record.createdAt,
      record.retryAt,
      JSON.stringify(record),
    );
  }

  #schedule() {
    const write = this.#alarmWrites.then(async () => {
      const { due } = this.ctx.storage.sql
        .exec<{ due: number | null }>("SELECT min(retry_at) AS due FROM submissions")
        .one();
      if (due === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(due);
    });
    this.#alarmWrites = write.catch(() => undefined);
    return write;
  }

  #process(record: SubmissionRecord, reconcile: boolean) {
    const active = this.#active.get(record.id);
    if (active) return active;

    const run = this.#advance(record, reconcile).finally(() => this.#active.delete(record.id));
    this.#active.set(record.id, run);
    return run;
  }

  async #advance(record: SubmissionRecord, reconcile: boolean) {
    // Arm recovery before calling an external service. The next alarm can
    // reconcile an issue or rejoin a Pi operation if this object stops.
    record.retryAt = Date.now() + (record.issueUrl ? MODEL_RETRY_MS : GITHUB_RETRY_MS);
    this.#save(record);
    await this.#schedule();
    if (record.issueNumber !== undefined && record.summary) {
      try {
        if (!this.env.GITHUB_TOKEN) throw new Error("Missing GitHub access.");
        await new GitHub(record.input.repository, this.env.GITHUB_TOKEN).ensureSummary(
          record.issueNumber,
          record.summary,
          record.id,
        );
        record.status = "ready_for_triage";
        record.reason = undefined;
        record.retryAt = null;
      } catch {
        record.reason = "The summary is saved. Skillbert will retry posting it to GitHub.";
        record.retryAt = Date.now() + GITHUB_RETRY_MS;
      }
    } else if (record.issueUrl) {
      const result = await this.env.PI.getByName("radius").summarize(
        record.id,
        record.modelAttempt,
        record.input.original,
      );
      if (result.summary !== undefined) {
        record.summary = result.summary;
        record.status = "publishing_summary";
        record.reason = undefined;
        record.retryAt = Date.now();
      } else {
        record.status = "waiting_for_model";
        record.reason = result.reason;
        record.modelAttempt++;
      }
    } else {
      try {
        if (!this.env.GITHUB_TOKEN) throw new Error("Missing GitHub access.");
        const issue = await new GitHub(record.input.repository, this.env.GITHUB_TOKEN).ensureIssue(
          record,
          reconcile,
        );
        record.issueNumber = issue.number;
        record.issueUrl = issue.html_url;
        record.status = "queued";
        record.reason = undefined;
        record.retryAt = Date.now();
      } catch {
        record.reason = "GitHub issue creation is pending. Skillbert will retry.";
      }
    }
    this.#save(record);
    await this.#schedule();
    return record;
  }
}
