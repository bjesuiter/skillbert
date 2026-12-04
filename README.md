# Skillbert

Skillbert is a skill-maintenance agent. From any project, you can ask your agent to submit an idea for a new or existing skill over MCP. Skillbert returns a GitHub issue link and works through the inbox in the background. You can check its status through MCP and review any proposed change in GitHub.

The goal is to capture improvements while they’re fresh and get back to work without making skill maintenance a second job.

See the [V1 workflow map](docs/workflow.md).

## Local implementation

The Worker handles MCP intake and status, GitHub issue creation, and background summaries through Pi Durable. With Daytona configured, it also collects repository evidence, classifies placement, reviews the result, and saves an implementation plan. The triage rollout stops at `plan_ready`. The workflow map describes the later editing, PR, and closure stages.

Run `bun install`, `bun run check`, and `bun run test`. The checks use oxlint, oxfmt, and TypeScript. Run `bun run format` to apply formatting.

`bun run build` bundles the Worker with tsdown into `dist/index.js`. The tests run this bundle in a local Workers runtime with simulated GitHub and model responses. Wrangler provides local development and runtime type generation.

For a local Worker, set `SKILLS_REPOSITORY` to `owner/repo` and configure `SKILLBERT_MCP_TOKEN` and `GITHUB_TOKEN` as secrets. The GitHub identity needs issue write access and pull request read access. Clients call `/mcp` with the bearer token and can use `submit_skill_change`, `get_submission`, `list_submissions`, and `get_submission_trace`.

`list_submissions` includes ideas awaiting issue creation and submissions with an open GitHub issue or linked pull request. Pass `archived: true` to include closed issues and closed or merged pull requests.

Set `RADIUS_API_KEY` to enable background model work. Summaries use the Radius `cheap` alias by default, with `PI_MODEL` available as an override for the summary model. Triage uses `deepseek-v4.1-flash`, `clef-flash`, and `gemini-4-neon` for their respective stages. Without a key, issues still open and MCP shows `waiting_for_model`. [Radius API keys and budgets](https://radius.earendil.com/docs/organizations)

Set `DAYTONA_API_KEY` to enable workspaces for triage. `DAYTONA_SNAPSHOT` optionally overrides the default sandbox image. Without Daytona configured, summarized submissions can still reach `ready_for_triage`. Once Daytona is configured, resubmit the same payload and request ID to start triage on an existing `ready_for_triage` submission.

Use `get_submission_trace` with a submission ID to inspect stage inputs and outputs, and pass its continuation cursor to read the next page. A `plan_ready` submission has a saved plan tied to the reviewed SHA that a later editing stage can resume. Skillbert posts a short informational summary of the saved plan to the GitHub issue and retries publication independently of the checkpoint.

## Deploy with Alchemy

Connect your Cloudflare account with `bun alchemy profile edit --add Cloudflare`. Provide `SKILLS_REPOSITORY` in the deployment environment. Set `PI_MODEL` there if you want to override the default.

In the deployed Worker's **Settings → Variables and Secrets**, add `SKILLBERT_MCP_TOKEN`, `GITHUB_TOKEN`, `RADIUS_API_KEY`, and `DAYTONA_API_KEY` as secrets. The MCP endpoint requires its token, the GitHub token enables issue access, the Radius key enables model work, and the Daytona key enables workspace access.

Run `bun run deploy --stage prod`. The command builds the Worker with tsdown and Alchemy uploads that bundle as-is, with the `INBOX` and `PI` SQLite Durable Object bindings. The `prod` stage uses the Worker name `skillbert`, and other stages get their own names. Alchemy manages deployment state in Cloudflare and may prompt to create its state store the first time. [Alchemy Cloudflare setup](https://alchemy.run/cloudflare/accounts-and-tokens/) · [Alchemy state store](https://alchemy.run/state-store/)
