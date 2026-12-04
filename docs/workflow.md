# Skillbert V1 workflow map

Skillbert takes ideas for changes to existing skills. GitHub Issues in the skills repository is the inbox. GitHub is where the owner receives notifications and decides whether to merge a pull request.

## Definition of done

The source agent can move on as soon as Skillbert saves the submission. The MCP response gives the submission ID and, when GitHub is reachable, the issue URL. If GitHub is unavailable, the response gives the ID and `waiting_for_github`. The issue URL becomes available through MCP after a successful retry.

Skillbert records a linked pull request, a closure recommendation, or a specific blocker. Authorized agents can list submissions and inspect their status and links on demand through MCP.

- **Automated checks.** Verify that a model outage still permits issue creation, the issue quotes the submitted text verbatim, an accepted submission survives a restart, a retry after an uncertain GitHub response reconciles the existing issue, and another authorized MCP client can inspect the status. Verify that a reply prevents auto-close and that an unanswered recommendation can close after 14 days. Check that a proposed change applies to the recorded base commit and record the results of any repository checks.
- **Human review.** The owner decides if a proposed change should merge. GitHub is the place to review the change or reply to a closure recommendation.

## Project agent's turn

1. **Task.** Submit the source repository, skill name or path, installed commit SHA, and the idea. Include observed behavior, desired behavior, and a short example when available.
   - **Uses.** The source conversation and installed skill metadata, reachable to the submitting agent. The submitted text must be suitable to quote in the configured skills repository.
   - **Trusted.** The agent submits when asked and returns to the project after the receipt.

## Skillbert's intake turn

2. **Task.** Save the submission. Create an issue from a fixed template with the metadata and the original submission quoted verbatim. Return the submission ID and issue URL. Retry if GitHub is unavailable.
   - **Uses.** Submitted fields, durable job storage, and the configured GitHub repository. The deployment needs access to create and read issues.
   - **Trusted.** Skillbert can create the issue. This step works without a model.

_Handoff artifact. An MCP receipt with the submission ID, status, and issue URL when available._

## Skillbert's background turn

3. **Task.** Add a concise summary using only facts supported by the submission. Keep the original quote and its uncertainty intact. If the model is unavailable, record `waiting_for_model` with the reason and retry in the background.
   - **Uses.** The issue and a configured model, which the deployment must supply.
   - **Trusted.** Skillbert can add the summary to its issue.
4. **Task.** Fetch the installed revision and the current default branch. Read relevant past issues and pull requests.
   - **Uses.** GitHub history and a working checkout. GitHub access must cover the repository and the cited revision. If a necessary revision is unavailable, record the missing evidence.
   - **Trusted.** Skillbert can read the configured repository and its history.
5. **Decide.** Determine whether a change would help. If the skill changed since installation, assess whether the current version would have helped in the reported case. Cite the evidence for the decision.
   - **Uses.** The submission, both skill versions, and relevant GitHub history.
   - **Trusted.** Skillbert can decide whether to prepare a change or recommend closure.
6. **Task.** For a change worth making, edit and check it against the current version, then open a linked pull request from a proposal branch. Otherwise, post a closure recommendation with the reason and closing date, and mention the owner. If work is blocked, record the blocker in MCP status.
   - **Uses.** The decision, repository checks where available, and GitHub issue and pull request access.
   - **Trusted.** Skillbert can publish proposal branches, pull requests, and issue comments. The owner merges changes.

_Handoff artifact. A GitHub issue with a linked pull request or a comment that explains the closure recommendation and deadline. MCP provides the status and links on demand._

## Owner's turn

7. **Decide.** Review and merge a pull request, close the issue, or reply to a closure recommendation. A reply from the owner cancels the timer and leaves the issue open.
   - **Uses.** The GitHub issue, discussion, pull request, and the owner's judgment.

## Skillbert's follow-up turn

8. **Task.** After 14 days, check the live issue and comments. If the issue is still open and the owner has not replied since the recommendation, close it and record that the deadline passed. If GitHub cannot be checked, retry the check before closing.
   - **Uses.** The saved deadline, configured owner identity, and current GitHub issue and comments.
   - **Trusted.** Skillbert can close an unanswered issue after the deadline.
9. **Remember.** Use issue discussions and pull request outcomes as evidence in later jobs. A timeout records that no reply was received. A repository Markdown document can hold more detailed guidance if it becomes necessary.
   - **Uses.** GitHub issue and pull request history, including reasons the owner chose to record there.

_Handoff artifact. The final state is visible in GitHub and in on-demand MCP status._

## How it got here

- **Existing process.** The owner noticed a needed change and opened a T3 Code thread in the skills repository. The agent edited the skill, merged it into `main`, and reinstalled the skills locally. There was no formal skill verification step.
- **Implementation direction.** The MCP endpoint runs in a Cloudflare Worker. A SQLite Durable Object stores receipts and status. A second Durable Object runs `@earendil-works/pi-durable` and uses Radius for model calls. The Cloudflare `PiHarness` adapter handles its storage and wake-ups. The proposed Git workspace is a fresh Linux container per job. GitHub write credentials stay in the Worker, and notifications use a distinct GitHub identity. [Cloudflare Pi integration](https://developers.cloudflare.com/agents/harnesses/pi/) · [Cloudflare Git workspace example](https://developers.cloudflare.com/sandbox/commands/run-tests-from-a-git-repository/)
- **Later work.** New-skill ideas are a separate V2 workflow. PR feedback automation, a dedicated UI, and automatic local installation can be designed separately. GitHub handles V1 notifications, and MCP provides status when asked.
