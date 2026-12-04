# Skillbert V1 workflow map

Skillbert takes ideas for changes to existing skills and for new skills. GitHub Issues in the skills repository is the inbox. GitHub is where the owner receives notifications and decides whether to merge a pull request.

## Definition of done

The source agent can move on as soon as Skillbert saves the submission. The MCP response gives the submission ID and, when GitHub is reachable, the issue URL. If GitHub is unavailable, the response gives the ID and `waiting_for_github`. The issue URL becomes available through MCP after a successful retry.

Skillbert records a linked pull request, a closure recommendation, or a specific blocker. Authorized agents can list submissions and inspect their status and links on demand through MCP.

- **Automated checks.** Verify that a model outage still permits issue creation, the issue quotes the submitted text verbatim, an accepted submission survives a restart, a retry after an uncertain GitHub response reconciles the existing issue, and another authorized MCP client can inspect the status. Verify that a reply prevents auto-close and that an unanswered recommendation can close after 14 days. Check that a proposed change applies to the recorded base commit and record the results of any repository checks.
- **Human review.** The owner decides if a proposed change should merge. GitHub is the place to review the change or reply to a closure recommendation.

## Project agent's turn

1. **Task.** Submit the repository, its installed commit SHA, and the idea. Include a skill name or path when the idea refers to a known skill. Include observed behavior, desired behavior, and a short example when available. The installed commit is required for new-skill ideas too. It anchors the catalog the submitter saw and helps Skillbert look for matching work since that revision.
   - **Uses.** The source conversation and installed skill metadata, reachable to the submitting agent. The submitted text must be suitable to quote in the configured skills repository.
   - **Trusted.** The agent submits when asked and returns to the project after the receipt.

## Skillbert's intake turn

2. **Task.** Save the submission. Create an issue from a fixed template with the supplied metadata and the original submission quoted verbatim. Return the submission ID and issue URL. Retry if GitHub is unavailable.
   - **Uses.** Submitted fields, durable job storage, and the configured GitHub repository. The deployment needs access to create and read issues.
   - **Trusted.** Skillbert can create the issue. This step works without a model.

_Handoff artifact. An MCP receipt with the submission ID, status, and issue URL when available._

## Skillbert's background turn

3. **Task.** Add a concise summary using only facts supported by the submission. Keep the original quote and its uncertainty intact. If the model is unavailable, record `waiting_for_model` with the reason and retry in the background.
   - **Uses.** The issue and a configured model, which the deployment must supply.
   - **Trusted.** Skillbert can add the summary to its issue.
4. **Prepare evidence.** Fetch the installed revision and the current default branch. Read the current skill catalog and retrieve candidate issues and pull requests, including pending work and changes since the installed revision.
   - **Skill lookup.** Accept a skill name or repository-relative path. Match names fuzzily when needed and use Git history to trace moves between revisions.
   - **Missing installed revision.** Continue if the current skill is readily identifiable on the default branch. Record the missing revision and base the assessment on the available evidence.
   - **Current catalog.** Read each skill's name, repository-relative path, and declared description directly from the repository. Request Radius model `deepseek-v4.1-flash` explicitly to extract short, sourced descriptions of when the skill applies and what it delivers. Mark scope that the source leaves unclear. Pin the catalog and excerpts to the evaluated default-branch SHA.
   - **Extraction cache.** Key each extraction by the hash of the source file contents, the extraction prompt version, and the concrete model ID. Record the requested route, configured upstream model, and model reported for the request as separate fields when available. For reusable cache entries, use a pinned model or a route whose concrete serving model can be established. If the serving model is unresolved, record that and avoid treating the alias or the configured upstream model as proof of which checkpoint served the request. [DeepSeek extraction research](deepseek-evidence-extraction.md)
   - **Extraction checks.** Verify that cited excerpts match the source. For labeled examples, read the full skill first and record which triggers, completion conditions, and exclusions must survive extraction, with source references. Compare the compact entry to those labels. Replay disputed placements with the full source to see whether the omitted detail changes the recommendation.
   - **Change history.** For the reported skill and likely matches, use Git to collect file changes between the installed and current revisions, including additions, moves, and instruction diffs. Request Radius model `deepseek-v4.1-flash` to identify which changes matter to the request. Save the source references used in the assessment.
   - **Relevance of related work.** Search GitHub by skill name, path, and requested behavior. Retrieve the title, state, link, and source text of each candidate deterministically. Give Clef Flash the original request, relevant clarifications, the requested behavior and trigger as stated, and short sourced descriptions of the skills implicated by the request or the candidate item. Mark unresolved details as unknown. Ask one yes-or-no question per candidate about whether it describes a skill boundary that changes placement, work covering the same behavior and trigger, or a change that could already satisfy the request. Keep the results and search coverage in the trace. Carry relevant evidence into placement and retain uncertain candidates for the later evidence review. Verify whether a fix is present on the evaluated branch during that review.
   - **Uses.** The current default branch, GitHub history, and a working checkout. GitHub access must cover the repository and any cited revision. If a necessary revision is unavailable, record the missing evidence.
   - **Trusted.** Skillbert can read the configured repository and its history.
5. **Classify.** Give Cloudflare Clef Flash (`clef-flash`) the original submission, relevant clarifications, both revision identifiers, the compact catalog, and the relevant change and issue/PR excerpts. Give it one update option per current skill, a new-skill option, and an option to propose no work. Use the general inference route `cheap` for intake summaries. [Radius model catalog](https://radius.pi.dev/v1/config)
   - **Evaluation.** Replay saved inputs through TypeSafe Jev (`jev`) and full Cloudflare Clef (`clef`) to compare their choices against the owner's labels. Use replay results to evaluate whether either classifier would help on uncertain cases before enabling automated escalation.
   - **Model output.** A choice question on the Radius Decision endpoint returns the selected option, probabilities by option, and confidence. To test a specific reason, ask a separate typed question about the evidence or offer named evidence items as choices. Validate the response before using it. Use labeled examples to evaluate score and margin thresholds. The closure decision still requires evidence that the need was addressed. [Radius API schema](https://radius.pi.dev/v1/openapi.json) · [Pi Decision client](https://github.com/earendil-works/pi/blob/main/packages/ai/src/api/pi-decision.ts)
6. **Interpret the result.** Give Radius model `gemini-4-neon` the Clef Flash selection and probabilities alongside the relevant skill files, commits, issues, and PRs. Compare the full instructions for the leading candidates with the compact extracts Clef Flash saw. Cite any trigger, completion condition, or exclusion that the extraction omitted or misstated and explain whether it changes the placement. Ask what evidence supports the selection, what contradicts it, and which missing facts would change the decision. If the current skill changed since installation, assess whether it would have helped in the reported case.
   - **Triage comment.** After interpretation completes, post one GitHub comment for the run with the option Clef Flash selected, the Gemini 4 Neon interpretation with evidence links, and Skillbert's next action or clarification question. Keep the full inputs and outputs in the Inbox Durable Object. Reuse the run's comment when retrying publication.
   - **Update an existing skill** when the evidence identifies a specific gap that fits the skill's purpose. This can apply to ideas submitted as new skills.
   - **Create a new skill** when the evidence supports a distinct purpose that does not fit an existing skill.
   - **Recommend closure** only when evidence shows that the case has clearly been handled. Cite the change or existing guidance that addresses it. If the model expects limited use, record that assessment for the owner to consider during review.
   - **Ask for clarification** in a GitHub issue comment when there is a material contradiction or the evidence is insufficient to support the selection. Cite the conflicting evidence or name the missing fact. Leave the issue open while waiting. The closure timer starts only after a closure recommendation.
   - **Link overlapping work.** If an open issue or PR already covers the gap, link it, record what the new report adds, and leave the new issue open. Reassess the gap against the current skill when the linked issue closes or the linked PR merges or closes. The owner can close the submission issue directly, and Skillbert can close it through the closure recommendation and deadline process.
   - **Uses.** The submission, both skill versions, and relevant GitHub history.
   - **Trusted.** Skillbert can decide whether to prepare a change or recommend closure.
7. **Plan and implement.** For a supported update or new skill, make a separate `gemini-4-neon` call to plan the change before editing. The plan identifies the target files, the intended behavior, concise changes to the skill instructions, and how to verify the result. Apply the plan against the current version, run available checks, and open a linked pull request from a proposal branch. For an evidence-backed closure recommendation, post the reason and closing date and mention the owner. If work is blocked, record the blocker in MCP status.
   - **Planning clarification.** If the planning call finds an unresolved requirement that would materially change the edit, save and post its focused question in GitHub and pause planning. Keep the verified placement and source references with the question so an answer can resume planning directly when the evidence still applies.
   - **Saved plan.** When no clarification is needed, save the completed plan in the Inbox Durable Object with the triage run ID and reviewed base SHA. Expose the plan, including intended behavior, files to change, and verification steps, through `get_submission_trace`. Continue with implementation once the plan is saved.
   - **Plan checkpoint.** The triage rollout stops at `plan_ready`. The saved plan has a stable ID and remains available across Worker restarts. When the editing stage is enabled, it can resume by submission and plan ID, check the current base against the reviewed SHA, and reuse the plan if that SHA still applies. A stale base sends the submission back for reassessment before editing.
   - **Plan-ready note.** After saving the structured plan, use `deepseek-v4.1-flash` to summarize it briefly in plain text. Post one informational GitHub comment per plan with the summary and a line explaining that the comment does not trigger reviews or decisions. Include the informational marker and record the comment in the trace. Retry a failed summary or post while keeping the saved plan available through MCP.
   - **Plan format.** Store a structured result from Gemini. A clarification includes a focused question and the missing requirement. A ready plan contains a goal, allowed repository-relative paths, a short description of the change in each file, and verification steps. Skillbert supplies the run ID and reviewed base SHA. The plan is readable by an agent and remains separate from the edits the implementation session actually makes.
   - **Implementation tools.** Start a separate Gemini 4 Neon Pi Durable session using the saved plan. Register repository tools backed by the submission's Daytona sandbox: list files, read files, replace an exact text range, create a file, inspect the working diff, and run a named repository check. Keep planning tools read-only. Validate the workspace's base SHA and confine writes to the approved plan paths. Treat a stale base or mismatched edit as a reason to reassess before continuing. Skillbert code creates the proposal branch and publishes the PR after checking the diff; the harness receives no GitHub write tools or arbitrary shell access.
   - **Uses.** The evidence review, the implementation plan, repository checks where available, and GitHub issue and pull request access.
   - **Trusted.** Skillbert can publish proposal branches, pull requests, and issue comments. The owner merges changes.

_Handoff artifact. A GitHub issue with a linked pull request or a comment that explains the closure recommendation and deadline. MCP provides the status and links on demand._

## Owner's turn

8. **Decide.** Review and merge a pull request, close the issue, or reply to a closure recommendation. A reply from the owner cancels the timer and leaves the issue open.
   - **Uses.** The GitHub issue, discussion, pull request, and the owner's judgment.

## Skillbert's follow-up turn

Mark informational comments authored by Skillbert with the hidden HTML marker `<!-- skillbert:informational -->`. In the refresh step, recognize the marker only on comments from the configured Skillbert identity. Record the skip and bypass comment classification. Comments from the owner or other authors follow the regular comment handling even if they contain the same marker.

Use one Clef Flash choice decision per new comment from another author, including an automated tool. Give it the original submission, previous placement and review outcome, the saved step and any open clarification question, and the new comment. Ask which action the comment warrants:

- **Do nothing.** The comment acknowledges or repeats the discussion without changing the outcome.
- **Refresh evidence.** The comment requests a fresh triage run or introduces a source or fact that needs to be checked before placement can be revisited.
- **Resume at placement.** The comment clarifies where the work belongs and the saved repository evidence still applies. Rerun placement and interpretation with the answer.
- **Resume at planning.** The comment answers an implementation question for a verified placement. Reuse that placement and plan with the answer.

When Skillbert asks for clarification, save which step needs the answer. Before running a queued action, check repository revision and linked-work state in code. If evidence changed, refresh the affected sources before using them. Proceed directly to planning only when the earlier placement still applies. The planning call can send a change of scope back to placement before editing. Read the full issue discussion when resuming. Record the model's choice, the actual entry point, why it was chosen, and which work was reused. Deduplicate comment checks and queued work across retries and manual refreshes.

Run the same GitHub check every 15 minutes while a submission awaits a reply or linked work. An authorized MCP client can request an immediate refresh for one submission by ID. Return the observed status and whether triage was queued. Reuse the same check and deduplicate work when a refresh coincides with a scheduled check. If a checked submission has a closure deadline, the normal deadline rules apply.

9. **Task.** After 14 days, check the live issue and comments. An owner reply cancels the deadline regardless of whether it queues triage. A comment from another author can queue reassessment through the comment check. Keep the deadline while the closure recommendation still applies, and resolve any pending reassessment before closing. Close the issue if it remains open, the deadline still applies, and the evidence still supports closure. Record the closure and the absence of an owner reply. If GitHub cannot be checked, retry the check before closing.
   - **Uses.** The saved deadline, configured owner identity, and current GitHub issue and comments.
   - **Trusted.** Skillbert can close an unanswered issue after the deadline.
10. **Remember.** Use issue discussions and pull request outcomes as evidence in later jobs. A timeout records that no reply was received. A repository Markdown document can hold more detailed guidance if it becomes necessary.

- **Decision history.** Keep one record per triage run in the Inbox Durable Object's SQLite storage, keyed by submission and run. Store the exact classifier input, including the question, ordered candidates, evidence and revision SHAs, with the full classifier output, model identifier and version when available, and Skillbert's eventual action and cited evidence. Preserve the original record when the submission is reassessed.
- **Debug trace.** Expose `get_submission_trace({ id, cursor? })` as a read-only MCP tool for callers authorized to inspect the submission. Return chronological, paginated events covering the whole submission, from intake and evidence collection through classification, interpretation, planning, edits, checks, GitHub actions, and final status. For each step record what triggered it, what happened, and the reason or evidence for any decision or state change. Include waits, retries, and checks that leave the submission unchanged. Record the run ID, stage, timestamp, model and prompt version, exact application input sent and response received, and action or error when applicable. For comment checks, include the prior outcome and open question Skillbert used, the GitHub comment link, and whether it queued a run. Keep credentials out of the trace. An existing submission with no recorded events returns an empty trace.
- **Debugging trial.** On a test submission waiting for clarification, post an acknowledgment and verify through MCP that the trace records it without queuing triage. Then post a direct answer, use manual refresh, and verify through MCP that the trace shows what Clef Flash saw and which follow-up run it queued.
- **Owner feedback.** During GitHub refresh, attach explicit feedback from the owner to the run being reviewed. Save the comment ID and link, the expected action when stated, and the reason or new evidence. Deduplicate repeated refreshes by comment ID and track edits to that comment. If the run or intended action is unclear, preserve the comment as feedback and leave the expected action unset.
- **Test cases.** Use runs with an explicit expected action as labeled examples. Record whether the expected action was supported by the original input or required new evidence. A clarification that supplies a missing fact can label the follow-up run. Leave cases without an explicit expected action unlabeled.
- **Uses.** GitHub issue and pull request history, including reasons the owner chose to record there.

_Handoff artifact. The final state is visible in GitHub and in on-demand MCP status._

## Sandbox workspace lifecycle

Proposed workspace provider: Daytona persistent Linux container sandboxes. Keep MCP, the submission inbox, and orchestration on Cloudflare. The Inbox Durable Object stores the Daytona sandbox ID for each submission. [Daytona persistence](https://www.daytona.io/docs/en/persistence/) · [Daytona lifecycle](https://www.daytona.io/docs/en/sandboxes/)

1. **Collect evidence.** Create one persistent sandbox per submission with Git and Bun, then clone the skills repository. Save the repository evidence and evaluated SHAs in the Inbox Durable Object. Stop the sandbox while models run or Skillbert waits. Keep automatic deletion and the wall-clock TTL disabled while the submission is active.
2. **Start and work.** Start the same sandbox when Git or repository checks are needed. Its checkout, `.git` directory, and edits persist across stop and start. Fetch any changes and verify the intended base before editing. Stop again while waiting for a reply or PR review. Daytona can archive stopped container sandboxes during long waits and restore them on start. Stopped sandboxes incur disk charges. Archived container sandboxes are unbilled. [Daytona billing](https://www.daytona.io/docs/billing)
3. **Clean up after merge.** Once GitHub confirms the submission's PR merged, delete the Daytona sandbox and clear its workspace reference. Preserve the submission, trace, and GitHub links in the Inbox Durable Object. Record cleanup in the trace and retry partial cleanup as needed.

## How it got here

- **Existing process.** The owner noticed a needed change and opened a T3 Code thread in the skills repository. The agent edited the skill, merged it into `main`, and reinstalled the skills locally. There was no formal skill verification step.
- **Implementation direction.** The MCP endpoint runs in a Cloudflare Worker. A SQLite Durable Object stores receipts and status. A second Durable Object runs `@earendil-works/pi-durable` and uses Radius for model calls. The Cloudflare `PiHarness` adapter handles its storage and wake-ups. GitHub write credentials stay in the Worker, and notifications use a distinct GitHub identity. [Cloudflare Pi integration](https://developers.cloudflare.com/agents/harnesses/pi/)
- **Later work.** PR feedback automation and automatic local installation can be designed separately. GitHub handles V1 notifications, and MCP provides status and debugging traces when asked.
