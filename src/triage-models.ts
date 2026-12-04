import * as v from "valibot";
import type { SkillbertEnv } from "./env";

export const DEEPSEEK = "deepseek-v4.1-flash";
export const GEMINI = "gemini-4-neon";
export const CLEF = "clef-flash";
export const PROMPT_VERSION = "triage-v1";

const probability = v.pipe(v.number(), v.minValue(0), v.maxValue(1));
const choiceAnswer = v.object({
  type: v.literal("choice"),
  choice: v.string(),
  probabilities: v.record(v.string(), probability),
  confidence: probability,
});
const boolAnswer = v.object({
  type: v.literal("bool"),
  probability,
});
const decisionAnswer = v.variant("type", [choiceAnswer, boolAnswer]);
type DecisionAnswer = v.InferOutput<typeof decisionAnswer>;
export type ChoiceAnswer = v.InferOutput<typeof choiceAnswer>;

const text = (length: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(length));
export const extractionBatch = v.array(
  v.object({
    id: text(100),
    trigger: v.nullable(text(160)),
    outcome: v.nullable(text(160)),
    exclusion: v.nullable(text(160)),
    quotes: v.pipe(v.array(text(320)), v.maxLength(3)),
  }),
);
export type Extraction = v.InferOutput<typeof extractionBatch>[number];

export const revisionReview = v.object({
  relevantChanges: v.pipe(v.array(text(320)), v.maxLength(10)),
});
export const interpretation = v.object({
  action: v.picklist(["proceed", "clarify", "already_addressed", "overlap"]),
  reason: text(1400),
  evidence: v.pipe(v.array(text(600)), v.maxLength(12)),
  question: v.optional(text(600)),
});
export type Interpretation = v.InferOutput<typeof interpretation>;

const repositoryPath = v.pipe(
  text(500),
  v.check(
    (path) =>
      !path.includes("\\") &&
      !Array.from(path).some((character) => character.charCodeAt(0) < 32) &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git"),
  ),
);
export const planResult = v.variant("type", [
  v.object({
    type: v.literal("clarification"),
    question: text(600),
    missingRequirement: text(900),
  }),
  v.object({
    type: v.literal("plan"),
    goal: text(1200),
    files: v.pipe(
      v.array(v.object({ path: repositoryPath, change: text(1500) })),
      v.minLength(1),
      v.maxLength(20),
      v.check((files) => new Set(files.map(({ path }) => path)).size === files.length),
    ),
    verification: v.pipe(v.array(text(600)), v.minLength(1), v.maxLength(10)),
  }),
]);

export type PlanDetails = Extract<v.InferOutput<typeof planResult>, { type: "plan" }>;
export interface PlanCheckpoint {
  planId: string;
  runId: string;
  baseSha: string;
  sandboxId: string;
  placement: string;
  plan: PlanDetails;
}

export type DecisionQuestion = {
  instructions: string;
  criteria: Record<string, string>;
  type: "bool" | "choice";
};

export async function decide(
  apiKey: string,
  body: { model: string; context: { state: object; questions: Record<string, DecisionQuestion> } },
) {
  const response = await fetch("https://radius.pi.dev/v1/decision", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
    redirect: "manual",
  });
  if (!response.ok) throw new Error(`Radius Decision returned HTTP ${response.status}.`);
  const raw: unknown = await response.json();
  const result = v.parse(v.object({ answers: v.record(v.string(), decisionAnswer) }), raw);
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(body.context.questions)) {
    const answer = result.answers[id];
    if (!answer || answer.type !== question.type)
      throw new Error("Radius omitted a requested decision.");
    if (answer.type === "choice") {
      const expected = Object.keys(question.criteria);
      if (
        !expected.includes(answer.choice) ||
        Object.keys(answer.probabilities).length !== expected.length ||
        expected.some((option) => !Object.hasOwn(answer.probabilities, option))
      ) {
        throw new Error("Radius returned an incomplete placement decision.");
      }
    }
    answers[id] = answer;
  }
  return { answers, raw };
}

export async function infer(env: SkillbertEnv, operationId: string, model: string, prompt: string) {
  if (!env.RADIUS_API_KEY) throw new Error("Skillbert needs a Radius API key.");
  const answer = await env.PI.getByName("radius").triageText(operationId, model, prompt);
  if (!answer.text) throw new Error(answer.reason ?? "Radius returned no usable inference.");
  return answer.text;
}

export function asJson(value: string): unknown {
  return JSON.parse(
    value
      .trim()
      .replace(/^\x60{3}(?:json)?\s*/i, "")
      .replace(/\s*\x60{3}$/, ""),
  );
}
