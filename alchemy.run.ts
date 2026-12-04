import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Inbox } from "./src/inbox";
import type { SkillbertPi } from "./src/pi";

export default Alchemy.Stack(
  "Skillbert",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const mcpToken = yield* Config.option(Config.Redacted("SKILLBERT_MCP_TOKEN"));
    const githubToken = yield* Config.option(Config.Redacted("GITHUB_TOKEN"));
    const radiusKey = yield* Config.option(Config.Redacted("RADIUS_API_KEY"));
    const daytonaKey = yield* Config.option(Config.Redacted("DAYTONA_API_KEY"));
    const daytonaSnapshot = yield* Config.option(Config.String("DAYTONA_SNAPSHOT"));
    const model = yield* Config.option(Config.String("PI_MODEL"));

    const worker = yield* Cloudflare.Worker("Worker", {
      name: stage === "prod" ? "skillbert" : undefined,
      main: "./dist/index.js",
      bundle: false,
      compatibility: { date: "2026-12-04", flags: ["nodejs_compat"] },
      env: {
        INBOX: Cloudflare.DurableObject<Inbox>("Inbox", { storage: "sqlite" }),
        PI: Cloudflare.DurableObject<SkillbertPi>("SkillbertPi", { storage: "sqlite" }),
        SKILLS_REPOSITORY: Config.String("SKILLS_REPOSITORY"),
        ...(Option.isSome(mcpToken) ? { SKILLBERT_MCP_TOKEN: mcpToken.value } : {}),
        ...(Option.isSome(githubToken) ? { GITHUB_TOKEN: githubToken.value } : {}),
        ...(Option.isSome(radiusKey) ? { RADIUS_API_KEY: radiusKey.value } : {}),
        ...(Option.isSome(daytonaKey) ? { DAYTONA_API_KEY: daytonaKey.value } : {}),
        ...(Option.isSome(daytonaSnapshot) ? { DAYTONA_SNAPSHOT: daytonaSnapshot.value } : {}),
        ...(Option.isSome(model) ? { PI_MODEL: model.value } : {}),
      },
    });

    return { url: worker.url };
  }),
);
