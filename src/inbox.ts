import { DurableObject } from "cloudflare:workers";
import type { SkillbertEnv } from "./env";
import { GitHub, type IssueActivity } from "./github";
import { DEFAULT_SUMMARY_MODEL, summaryPrompt } from "./pi";
import type { SubmissionInput, SubmissionRecord } from "./submission";
import { Triage, type TriageRun } from "./triage";

const GITHUB_RETRY_MS = 60_000;
const MODEL_RETRY_MS = 5 * 60_000;
const TRACE_PAGE_SIZE = 8;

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
      CREATE TABLE IF NOT EXISTS triage_runs (
        submission_id TEXT PRIMARY KEY,
        run TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trace_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        submission_id TEXT NOT NULL,
        event TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trace_events_submission ON trace_events (submission_id, cursor);
    `);
  }

  #submission(id: string) {
    const row = this.ctx.storage.sql
      .exec<{ record: string }>("SELECT record FROM submissions WHERE id = ?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.record) as SubmissionRecord) : null;
  }

  getSubmission(id: string) {
    const submission = this.#submission(id);
    if (!submission) return null;
    const run = this.#getRun(id);
    return {
      ...submission,
      runId: run?.id,
      stage: run?.stage,
      question: run?.question,
      plan: run?.plan,
    };
  }

  getTrace(id: string, cursor: number) {
    const submission = this.getSubmission(id);
    if (!submission) return null;
    const rows = this.ctx.storage.sql
      .exec<{ cursor: number; event: string }>(
        `SELECT cursor, event FROM trace_events WHERE submission_id = ? AND cursor > ?
         ORDER BY cursor LIMIT ?`,
        id,
        cursor,
        TRACE_PAGE_SIZE + 1,
      )
      .toArray();
    const page = rows.slice(0, TRACE_PAGE_SIZE);
    return {
      id,
      status: submission.status,
      plan: submission.plan,
      events: page.map((row) => ({ ...JSON.parse(row.event), cursor: row.cursor })),
      nextCursor: rows.length > TRACE_PAGE_SIZE ? page.at(-1)?.cursor : undefined,
    };
  }

  #getRun(id: string) {
    const row = this.ctx.storage.sql
      .exec<{ run: string }>("SELECT run FROM triage_runs WHERE submission_id = ?", id)
      .toArray()[0];
    return row ? (JSON.parse(row.run) as TriageRun) : undefined;
  }

  #saveRun(id: string, run: TriageRun) {
    this.ctx.storage.sql.exec(
      `INSERT INTO triage_runs (submission_id, run) VALUES (?, ?)
       ON CONFLICT(submission_id) DO UPDATE SET run = excluded.run`,
      id,
      JSON.stringify(run),
    );
  }

  #trace(id: string, stage: string, event: object, runId?: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO trace_events (submission_id, event) VALUES (?, ?)",
      id,
      JSON.stringify({ at: Date.now(), runId, stage, ...event }),
    );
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
    const existing = this.#submission(id);
    if (existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) {
        throw new Error("This request ID belongs to another submission.");
      }
      const active = this.#active.get(id);
      if (active) return active;
      if (existing.status === "ready_for_triage" && this.env.DAYTONA_API_KEY) {
        this.ctx.storage.transactionSync(() => {
          this.#queueTriage(existing);
          this.#save(existing);
        });
      }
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
    this.#trace(record.id, "intake", {
      phase: "completed",
      input,
      reason: "The submission was accepted.",
    });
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
    const triage = this.#getRun(record.id);
    if (triage) return this.#advanceTriage(record, triage);
    if (record.issueNumber !== undefined && record.summary) {
      try {
        if (!this.env.GITHUB_TOKEN) throw new Error("Missing GitHub access.");
        const url = await new GitHub(record.input.repository, this.env.GITHUB_TOKEN).ensureSummary(
          record.issueNumber,
          record.summary,
          record.id,
        );
        record.status = "ready_for_triage";
        record.reason = "Set DAYTONA_API_KEY to enable repository triage.";
        record.retryAt = null;
        this.ctx.storage.transactionSync(() => {
          this.#trace(record.id, "publish_summary", { phase: "completed", output: { url } });
          if (this.env.DAYTONA_API_KEY) this.#queueTriage(record);
          this.#save(record);
        });
      } catch {
        record.reason = "The summary is saved. Skillbert will retry posting it to GitHub.";
        record.retryAt = Date.now() + GITHUB_RETRY_MS;
      }
    } else if (record.issueUrl) {
      this.#trace(record.id, "summary", {
        phase: "started",
        model: this.env.PI_MODEL ?? DEFAULT_SUMMARY_MODEL,
        input: { prompt: summaryPrompt(record.input.original) },
      });
      const result = await this.env.PI.getByName("radius").summarize(
        record.id,
        record.modelAttempt,
        record.input.original,
      );
      this.#trace(record.id, "summary", {
        phase: result.summary ? "completed" : "failed",
        output: result,
      });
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
        this.#trace(record.id, "create_issue", {
          phase: "completed",
          output: { number: issue.number, url: issue.html_url },
        });
      } catch {
        record.reason = "GitHub issue creation is pending. Skillbert will retry.";
        this.#trace(record.id, "create_issue", { phase: "failed", reason: record.reason });
      }
    }
    this.#save(record);
    await this.#schedule();
    return record;
  }

  #queueTriage(record: SubmissionRecord) {
    const run: TriageRun = {
      id: crypto.randomUUID(),
      stage: "repository_evidence",
      attempt: 0,
      catalog: [],
    };
    this.#saveRun(record.id, run);
    record.status = "triaging";
    record.reason = undefined;
    record.retryAt = Date.now();
    this.#trace(
      record.id,
      "queue_triage",
      {
        phase: "completed",
        reason: "The summary is published and the repository workspace is configured.",
      },
      run.id,
    );
  }

  async #advanceTriage(record: SubmissionRecord, run: TriageRun) {
    const stage = run.stage;
    try {
      record.status = await new Triage(this.env, record, run, (stage, event) => {
        this.#trace(record.id, stage, event, run.id);
      }).advance();
      record.reason = undefined;
      record.retryAt = run.stage === "done" ? null : Date.now();
    } catch (error) {
      record.reason = run.plan
        ? "The plan is saved. Skillbert will retry publishing its summary."
        : "Triage is pending. Skillbert will retry the current stage.";
      // Re-read the last durable step so a failed attempt cannot advance a partially changed run.
      run = this.#getRun(record.id) ?? run;
      this.#trace(
        record.id,
        run.stage,
        {
          phase: "failed",
          reason: error instanceof Error ? error.message : "The triage step failed.",
        },
        run.id,
      );
      run.attempt++;
    }
    this.ctx.storage.transactionSync(() => {
      this.#saveRun(record.id, run);
      this.#save(record);
      if (stage === "planning" && run.plan && run.stage === "summarize_plan") {
        this.#trace(
          record.id,
          "plan_checkpoint",
          {
            phase: "completed",
            output: run.plan,
            reason: "The plan is durable. Editing requires a separate implementation run.",
          },
          run.id,
        );
      }
    });
    await this.#schedule();
    return record;
  }
}
