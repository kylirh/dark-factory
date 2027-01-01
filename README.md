# Dark Factory

A local command-line queue for small, reviewable changes to [Dark War](https://github.com/kylirh/dark-war). Give it a GitHub issue, a specific outcome and a file or directory scope. It runs one approved job in a separate clone, verifies the result and leaves a patch (and optional browser screenshot) for inspection.

**No recurring model calls or automatic merging by default.** Scheduled batches can opt in to `--merge-low-risk` for allowlisted low-risk changes. GitHub hosts this code and runs offline tests with fake providers. Jobs, logs and credentials stay off GitHub. A live provider receives the prompt and any context its client reads.

The [public dashboard](https://kylir.com/factory/) and optional iPhone widget show a bounded, read-only report. See [Firebase setup and privacy details](PUBLIC-DASHBOARD.md). Publishing is opt-in and independent of builds.

## Requirements

- Node.js 24 or newer, Git and npm. No npm install in this repository.
- GitHub CLI (`gh auth status`) for importing issues. The target checkout needs a GitHub remote.
- For live calls, sign in to your chosen native CLI (`codex`, `claude`, `agy`, or `grok`). Manual work and all checks work without AI subscriptions.
- For optional `--screenshot` verification, Chrome or Chromium (or set `FACTORY_BROWSER`).

Run `node --test *.test.mts` to check the installation. Run `./factory.mts help` for the command list.

## Progress, backlog and dashboard

The factory checks for file changes during a build. It also maintains a local shortlist of Dark War issues and a read-only dashboard. The two reporting commands work without a model subscription.

```sh
node backlog.mts sync
node dashboard.mts
open runs/dashboard.html
```

### What the progress guard measures

For up to 64 approved exact files of at most 1 MiB each, the builder compares content at launch and about once a minute. Creating a missing file or changing its contents resets the idle timer. Reading, thinking, rewriting identical bytes and touching timestamps do not. Only timing, counts and status go into `progress.json` outside the checkout.

After five idle minutes, losing five percentage points of five-hour capacity or 1.5 points of weekly capacity triggers a warning. Other activity can affect both balances. Ten continuously observable idle minutes stop the local builder, saving up to five minutes of the usual 15-minute limit. Long research can hit this limit too. Split broad features into a reproducible case, a tested change to one subsystem, then integration and playtesting. Each step should leave a verifiable result.

Globs, symbolic links, hard links, unsupported files and incomplete observations disable the idle cutoff. Independent quota checks and time limits still apply. A stopped job keeps its checkout. Inspect its diff before deciding whether to continue.

### From an open issue to a scheduled job

1. `node backlog.mts sync` reads open GitHub issues for `kylirh/dark-war`. It ranks candidates and records holds in `runs/backlog.json`. It never writes to GitHub. Issue text is untrusted data and cannot authorize work. A completed slice does not close its parent issue.
2. Use the existing `issue` and `approve` commands to define a local goal, regression check and exact files. For unattended refill, park the fresh approval before running it. For example, `node backlog.mts park my-job claude` requests one subscription-backed design review from Claude. The reviewer sees the local brief and scope, has no editing tools and cannot build the job. Choose a different reviewer if the builder is pinned to Claude.
3. Parking removes the job from the active queue before asking for review. Only an explicit approval of the unchanged design makes it eligible for refill. Review happens outside the queue lock and can overlap another session on the same account. A failed review, changed job or busy lock on return leaves the job parked without approval. Use `./factory.mts unqueue my-job` to return it to preparation before revising and approving again.
4. Sync can append reviewed jobs until three slots are occupied. It checks the base and checkout, current issue, competing work and existing queue first. A stale base needs a fresh job and review. A promoted job is queued and unscheduled. Running `next --run-included` or explicitly scheduling named jobs remains a separate decision. Ordinary manual jobs keep their existing workflow.

### Autonomous issue refinement

On this Mac a separate LaunchAgent runs `node refine.mts --run-included` daily at **6:10 AM local time**. On a new checkout this is opt-in. Running that command manually consumes the same daily slot. It can request one Claude Sonnet design and one independent Grok 4.7 review using the existing subscription checks. Both providers must be eligible before planning starts. The factory never buys credits. The Grok billing exception and limitations below still apply.

The refiner refreshes the shortlist and looks for one small, testable slice of an open issue authored by the Dark War owner. It skips existing jobs, held issues and previously reserved revisions. It looks at up to 20 shortlisted issues and sends bounded issue data and relevant tracked source excerpts to the two providers with tools disabled. It does not post to GitHub.

A proposal specifies the goal, implementation, acceptance criteria, regression case, exclusions and up to four exact existing TypeScript files, including a colocated test. Only eligible files in `src/client/systems/` and `src/engine/` can be proposed. The reviewer must approve the exact proposal fingerprint. A refusal, malformed response, changed issue, moved base, dirty checkout, conflicting job or full queue prevents publication.

An approved refinement enters the local queue without a calendar assignment. The queue has three active slots for automatic refill. The reviewer cannot build that job. The planner can. A separately enabled overnight runner can pick up these refinements. Before a build, the factory checks the approval, base and live issue revision again. Title, body, owner, open state or label changes invalidate the revision. Comments are excluded.

Inspect `runs/refinement.json` for the latest decision and `runs/refinements/YYYY-MM-DD/` for its private evidence, proposal, review and usage. The dashboard displays the outcome. Once reserved, the date and issue revision are spent even if a call fails. No automatic retries occur. Only after confirming a prior-day crash left an unfinished reservation can an operator run `node refine.mts release YYYY-MM-DD "reason"`. This records the reason and releases that unfinished reservation without starting work.

To pause only the daily refinement calls on this Mac, run `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.dark-factory.refine.plist`. Use `bootstrap` in place of `bootout` to resume. The separate backlog and dashboard schedules use no model calls.

### Overnight execution and recovery

[Phase 9](https://github.com/kylirh/dark-factory/issues/1) adds a separate, opt-in runner. On the original Mac, the user LaunchAgent invokes it at 10 PM, 1 AM and 4 AM local time. Each window admits one job in the first 15 minutes. Waking the Mac later skips that window. The same local hour cannot run twice. Other checkouts have no schedule unless you install one.

```sh
node auto.mts                 # Preview eligibility without a model call
node auto.mts --pause         # Stop future automatic launches and handoffs
node auto.mts --resume        # Allow future windows
node auto.mts --run-included  # Live only inside a window, includes low-risk integration
```

Pause leaves an active builder running and does not disable refinement or explicit batches. The runner considers only independently reviewed, unpinned refinements with the original audit, issue revision, exact safe files and matching clean Dark War main. A manual queue entry never opts in. The design reviewer cannot implement or repair the job. The shared lock is never stolen.

The runner journals each attempt before launch. It archives scoped binary patches and runs the usual formatting, type, test and build checks. Only an isolated type or test failure with known healthy usage and an unchanged patch can trigger one handoff to a different eligible provider within the same window. Failed or interrupted calls keep their work for inspection. A later window can preserve an abandoned checkout after a stale lock is resolved. It never replays that call. Look in the job directory for `auto.json`, `report.md`, check logs, patches and any proposed smaller milestones.

Only the existing low-risk allowlist can reach a push. The runner checks the exact commit, parent and verified tree against origin/main, including after an interrupted push. It moves only matching completed clones without extra refs to `runs/.recycle/`. This is recoverable storage, so it still consumes disk space. All other work stays in place.

### Subscription-aware routing

[Phase 10](https://github.com/kylirh/dark-factory/issues/2) records call duration, reported tokens, before and after balances and estimated changes in `outcomes.jsonl`. Check `routing.json` for scores and exclusions or `route-0.json` and `route-1.json` for individual overnight decisions. The router uses up to 20 comparable attempts per task class, provider and model. It separates passing checks from confirmed delivery and credits only the last attempt for a delivered job with a full commit ID.

After three usable readings, ranking considers the median of the larger of weekly percentage points and five-hour points divided by three, matching the relative 5-point and 15-point stop thresholds. This is a comparison score. Personal usage can affect it. Overlap, spikes and unavailable measurements do not count as free work. A reset invalidates the affected measurement. A known upcoming reset can add at most four ranking points. From 8 AM until 8 PM local time low headroom reduces ranking and unattended routing requires at least 30% five-hour capacity. Pins and hard limits still apply.

The new automatic runner requires disabled Grok pay-as-you-go even when a manual Premium exception exists. Other workflows retain their current billing checks. No billing settings change.

See the [remaining roadmap](https://github.com/kylirh/dark-factory/issues) for gameplay checks, planning, dashboard controls, multiple projects and weekly evaluation.

### Local refresh

The dashboard shows recorded balances and job totals from local run records, not live account readings. It does not send prompts. Reload the file after a refresh to see the latest snapshot. A merge requires a full commit ID on the sibling Dark War main branch. Applied changes in other repositories need separate verification. Triage uses labels and wording as hints. A broad scope, an older inactive issue or a prior attempt deserves another look. Suggested checklist excerpts are display-only.

On the original Mac, per-user LaunchAgents run sync daily at 6 AM local time and rebuild the dashboard every five minutes. The configurations are under `~/Library/LaunchAgents/local.dark-factory.{backlog,refine,auto,dashboard}.plist`. Other checkouts can schedule the commands above with absolute paths to Node and the scripts. Include Git and gh in PATH. No launch settings or private reports are committed. The scheduler runs in a logged-in user session.

A busy sync leaves the queue intact and records `runs/backlog-lock.json`. A later sync clears this diagnostic. The dashboard checks the owner of `runs/.checking`. If a crash leaves a stale or unreadable lock, verify the owner and confirm that no factory process or scheduled run is active before moving the stale file aside. Never remove a live lock. Retry sync after resolving a stale lock or GitHub access failure. The prior snapshot remains available with its original timestamp.

## Automatic selection

Sign in or out with the provider's own CLI. No factory configuration file is required. Use `./factory.mts doctor` for a local readiness report. Use `./factory.mts explain ID` after approval to preview the ranking without spending model tokens. These commands read account information and can take a few seconds.

The default approval permits **any eligible supported provider** to receive the task and access its isolated clone. Pin a provider if the project has sharing restrictions. At execution the factory checks login, available models, remaining allowance and billing holds. It excludes the designated reviewer. A manual provider or model pin never falls back. With no eligible match, the job is skipped. A change in quota immediately before launch also skips the job. Manual jobs retry only when you explicitly approve a correction. The overnight runner has its own single handoff rule.

| Approval option | Effect |
| --- | --- |
| `--strategy balanced` | Default. Prefer a small model for docs, medium for tests and regular code, high for sensitive or broad changes. |
| `--strategy economy` | Prefer lower expected token use within the task's capability requirements. |
| `--strategy quality` | Prefer a high tier model. |
| `--builder claude` | Restrict the builder to Claude, leaving model selection automatic. |
| `--model sonnet` | Pin a catalog ID or alias. Overrides the tier preference, never billing or quota checks. |

Discovery reads the Codex CLI's local visible model cache, Claude's standard aliases, Gemini effort variants from `agy models` and first-party numeric Grok models from `grok models`. Catalogs can be stale and aliases do not prove entitlement. Tiers are estimates. Codex and Claude receive an effort setting and Gemini uses the model suffix. Account checks cannot predict exact job consumption.

The local score combines task fit, checks passed, available headroom, estimated tokens and elapsed time. The last 20 comparable runs per model inform the ranking. Tokens and timing start influencing estimates after three observations. Applying a verified patch counts as an additional positive signal. `runs/history.jsonl` holds local outcomes, and each job's `routing.json` preserves the decision. Provider token accounting differs. Use these estimates for selection, not billing.

### Preview the whole queue

Run `./factory.mts plan` to project assignments in queue order from a single snapshot of subscription balances. It does not start jobs, reserve capacity or change approvals. Each projected pick counts toward the next one. In contrast, `explain ID` evaluates a single job as if it ran next.

Balanced automatic routing favors the provider with the fewest builder jobs in the last 24 hours among models in the winning tier within 12.5 score points of the leader. The higher score breaks ties. Only real builder attempts affect later runs. A provider with several models still has one workload count. Manual pins, quality and economy strategies retain their own ranking. Eligibility checks always apply. Actual choices can change as usage and outcomes arrive.

## First job

Run from the factory directory. This example uses a sibling checkout. Replace the scope with a real outstanding task.

```sh
./factory.mts issue docs-1 ../dark-war 503 \
  "Check the README setup requirements against the project's Node version and correct stale guidance. Keep the existing launch commands."
cat runs/docs-1/issue.md
./factory.mts brief docs-1
./factory.mts approve docs-1 README.md
./factory.mts next
```

Import saves the issue locally and pins the source's current **committed HEAD**. The clone has no push remote. Only your local brief and issue link enter the builder prompt. The issue body is untrusted reference material. Edit `runs/docs-1/brief.md` before approval to specify the expected result and one neighboring behavior to recheck.

`next` previews the oldest approved job. To change the scope, run `./factory.mts unqueue docs-1`, edit the brief and approve again. To execute one job after reviewing the preview and checking your allowance:

```sh
./factory.mts next --run-included
./factory.mts status
cat runs/docs-1/report.md
./factory.mts review docs-1
./factory.mts apply docs-1
```

`apply` verifies that the job is still unchanged since its last check and that the target repository is clean, then applies the patch with `git apply --3way` without committing or pushing.

An empty queue exits without calling a provider. Each manual invocation handles one job. Each job uses the base captured at import. Refresh dependent tasks from a new checkout after their prerequisites land.

An explicit `next` or scheduled build can run while you have local edits in Dark War. A reviewed build requires a separate clean clone without remotes at the approved commit. Local main, its tracking ref and GitHub main must still match that commit. The builder never receives a copy of your uncommitted changes. Integration, autonomous selection and backlog refill keep their clean-source requirements. A failed design check records a blocked job before any provider call. Inspect the report and prepare a fresh approval before trying again.

## One overnight batch on macOS

Choose one to ten fresh, independently approved jobs with exact files. Each gets one builder, with no reviewer, correction or automatic retry. Use `--builder gemini` for Antigravity, `--builder claude` for Claude Code, `--builder grok` for Grok Build or `--builder codex` for Codex. The first job ID identifies the whole batch. The others run in the listed order, even if other jobs are queued.

```sh
# Replace the IDs with your queued jobs. Choose a time 1 minute to 24 hours ahead.
./factory.mts schedule first "$(date -v+1H +%Y-%m-%dT%H:%M)" second third --run-included
./factory.mts status
# To cancel before the batch starts, run ./factory.mts cancel first
cat runs/first/overnight.log
cat runs/first/morning.md
```

The factory records CLI search paths at scheduling and checks CLI options and logins for each job at execution. A local LaunchAgent checks the time at login and at the scheduled minute. Keep the Mac signed in, awake, and the factory idle. A late start is allowed for eight hours. A busy lock prevents execution. Check the log and cancel any pending schedule before reapproving it.

All ten slots share one budget by default. Standard batches stop on failure, unknown usage, or 50,000 reported tokens. Place `--tokens=N` before `--run-included` when scheduling (1–125,000). This is a soft threshold between sessions. Providers account for cached inputs differently. It cannot enforce subscription limits. Jobs left unstarted by a standard batch stop return to `prepared`. Quota skips are marked `skipped`.

For opt-in resilient multi-provider batches (still bounded to 1–10 independent approved jobs, with no automatic retries or paid fallback; auto-merge stays off unless `--merge-low-risk` is passed), pass `--resilient` and optional `--exclude=PROVIDER[,...]` or `--merge-low-risk` before `--run-included`:

```sh
./factory.mts schedule first "$(date -v+1H +%Y-%m-%dT%H:%M)" second third \
  --resilient --merge-low-risk --run-included
```

- `--exclude=PROVIDER[,...]` validates provider names (`codex`, `claude`, `gemini`, `grok`), persists them in the hashed `batch.json` manifest without modifying `job.json` approvals, and excludes them from discovery and selection even for manual provider or model pins.
- **Recommended for independent jobs** — use `--resilient` without a token threshold. The factory records raw tokens, including any cached reads providers count. It checks the selected subscription again after each job and saves `quota-after.json`. A failed provider call, unavailable usage or an unusually large balance drop pauses that provider for the rest of this batch. Other eligible providers can take later jobs. The failed job stays available for inspection and gets no automatic retry. Unknown usage prevents automatic integration.
- To impose a soft per-provider token threshold, pass `--resilient --tokens=N` (1–125,000). Explicit thresholds and older saved batches retain their original stop rules, including stopping the batch on provider errors or unknown usage.
- Resilient batches continue after isolated verification failures or when no eligible provider is available. Integrity, scope and installation failures stop the batch and return unstarted jobs to `queued`.
- `--merge-low-risk` (default off) runs `integrate.mts` after a scheduled job finishes as `ready-for-inspection` with passed checks and known usage (never for failed, unknown-usage, or `review-required` jobs). It only targets a trusted, clean `main` branch in the sibling `dark-war` checkout for small, exact-scope changes on an explicit allowlist (docs, TypeScript tests, `tools/asset-compiler.test.mjs`, and approved input, UI, decision-summary, first-play hints, critical health, or contextual quotes files). On an unchanged fresh `main`, the exact verified tree can reuse checks; otherwise, if no changed paths overlap, it re-tests in an isolated checkout. Integration is fast-forward only via ordinary push, and any failure or mismatch leaves the job for manual review. Automated integration reduces manual steps but still carries risk; inspect `runs/<id>/integration-result.txt`, `morning.md`, and `briefing.mts` output.

The morning report (`runs/<first>/morning.md`) records outcomes, total tokens overall and per provider, holds, and review needs even when jobs fail. `briefing.mts` includes relevant blocked, skipped, and unstarted sibling batch context when reporting new builder activity. For model selection details, inspect `runs/<id>/routing.json`. For historical usage, inspect `runs/*/usage.log`. No server or database is needed.

## Cost, scope and review controls

**The flag is your confirmation that included usage is available.** Verify the account, remaining allowance, provider terms and overage settings before running. Disable paid overages and automatic top-ups. Authentication alone cannot establish remaining quota or guarantee zero charges. There is no automatic provider fallback.

| Approval flag                          | Behavior                                                            |
| -------------------------------------- | ------------------------------------------------------------------- |
| Exact paths or `dir/*` / `dir/**`      | Scope files allowed; sensitive paths always require exact approval  |
| `--builder codex\|claude\|gemini\|grok`      | Choose the builder CLI (default: `auto`; shorthand `--claude-builder`, `--gemini-builder`) |
| `--reviewer codex\|claude\|gemini\|grok`     | Send the checked patch to an independent reviewer (must differ from builder; shorthand `--review` uses `claude`) |
| `--fix`                                | Allow one extra builder invocation for a failing type check or test |
| `--screenshot`                         | Serve `apps/web/dist` locally and capture `runs/<id>/screenshots/web.png` |

Review and correction are opt-in. A job can invoke at most three CLI sessions. Each session may make multiple model requests. Builder prompts are capped at 6 KB and review packets at 24 KB. These limits exclude instructions and files the provider reads itself. Builder timeout is 15 minutes and review timeout is two minutes.

Changes to GitHub workflows, server, networking, Electron, saves and selected engine files require exact file approval (directory globs cannot authorize them) and trigger a review hold even without a paid call. Inspect `evidence.md` and any findings yourself. A review never grants merge permission.

For Gemini (`agy`) builds or reviews, check `agy login --status` and `agy usage`, disable credit overages, and optionally pin a Gemini ID from `agy models` with `--model` (e.g. `gemini-4-neon-medium`). You can also preview a packet without running it via `./factory.mts agent docs-1 gemini`.

### Grok Build

Use the [unified Grok Build CLI](https://docs.grok.com/build/cli/reference) (2.x). Run `grok login` with your subscription account on the Mac that will run the job. Check `grok whoami --format json` and `grok usage --json` locally. Keep credentials private and verify the trial is active before approving included usage.

Choose `--builder grok` for a manual or overnight build, or `--reviewer grok` for manual review of another builder's work. Grok builds use only first-party Grok model IDs. For unattended edits the factory passes an explicit Grok `Edit` permission for each approved path. The factory requests file tools for builds, an empty tool list for reviews, and disables web search, memory and subagents. Limits are 12 turns per build and one per review. No API key is needed.

## Subscription reserves

Run `node quota.mts` to read current five-hour and weekly percentages without a generation request. Live builders, corrections and reviewers check their own provider again immediately before launch. The factory skips a provider with **30% or less weekly** or **under 20% five-hour** remaining, or with unavailable limits. It logs the decision in the job's `quota.jsonl`. Scheduled skips leave the other independent jobs eligible. Use a fresh job to retry skipped work.

- Codex reads the ChatGPT account's Codex limits through its app server. The factory requires confirmation that no credits are available.
- Claude Code uses its interactive `/usage` display through macOS Expect in the already trusted sibling Dark War directory. The reader requests a full redraw after loading and requires explicit confirmation that usage credits are off. A trust prompt, UI change or unavailable display can cause a skip.
- Grok reports a [weekly limit](https://forum.cursor.com/t/enable-grok-usage-json-for-plan-usage-limits-outside-the-interactive-tui/181335) only. Its five-hour value is null. The default requires disabled pay-as-you-go. A missing or stale reset or incomplete usage response blocks a call. The factory cannot check your trial renewal date.
- Optional Grok Premium exception for accounts reporting unlimited pay-as-you-go: create a local `runs/.grok-included` containing only `Premium`. Remove it to restore the default. This permits first-party Grok calls only when the CLI reports zero cents spent and more than 45% weekly remaining. Keep automatic top-ups off. This setting does not change account billing. A running call can exceed the reserve and incur charges.
- Antigravity reads the Gemini Models group from `agy usage --json`. Factory sessions set `useG1Credits` to false. The full builder or review prompt is passed as one `-p` argument. Local process listings may expose that argument, so keep secrets out of briefs and review evidence.

During a call the factory samples the active subscription once a minute. It stops the local CLI if the balance becomes unavailable, reaches a reserve or falls by at least **5 weekly percentage points** or **15 five-hour points** since launch. Calls also time out after 15 minutes for builders and two minutes for reviewers. Partial work stays in the job checkout. No automatic purchases or account changes.

These are best-effort safeguards. Concurrent personal use counts toward the same drop. Delayed readings, in-flight remote work or a short burst can cross a reserve before the next check. Keep account-level automatic reload disabled separately.

## Use fewer tokens

For a small task, use the existing chat session or edit the isolated clone yourself. Skip approval and model execution entirely.

```sh
./factory.mts new local-1 ../dark-war "$(git -C ../dark-war rev-parse HEAD)" "Describe the scoped change"
# Work in runs/local-1/work
./factory.mts check local-1
./factory.mts review local-1
./factory.mts apply local-1
```

The first live [#503 run](https://github.com/kylirh/dark-war/commit/5ae7bfef) took 47 seconds including checks. One Codex invocation reported 17,934 tokens for a small test. It needed no review or retry. This is one observation, not a quota estimate or proof of savings.

## Verification and recovery

The Dark War check sequence is `npm ci`, Prettier on changed supported source and configuration files, `npm run type-check`, `npm test`, `npm run build:ts`, `npm run build:web` and `git diff --check`. Queued builds format those files before checking. Manual checks never format them. Each step has a ten-minute timeout. During manual iteration, `./factory.mts check ID --skip-install` skips `npm ci` when `node_modules` already exists and `package-lock.json` is unchanged since the last full check; queued runs always run `npm ci`. Run `./factory.mts screenshot ID` anytime after a web build to capture `runs/<id>/screenshots/web.png`. The runner uses a temporary Git index to include nonignored new files. A changed source tree invalidates the previous check result. Status reports `recheck` until you verify it again.

- `ready-for-inspection` means automated checks passed. Playtest relevant scenarios, inspect the diff and confirm the checked tree in `job.json` matches the intended commit before integrating.
- `review-required` means a human should inspect the sensitive patch and any independent review findings.
- `blocked` preserves partial work. Read `report.md`, `checks.log` and the provider logs. Repair manually and use `check`, or prepare a fresh job. The runner never retries authentication, provider errors or failed builds.
- `calls.jsonl` records invocation starts and modes. `usage.log` records elapsed time, exit status and reported tokens parsed from each provider (`codex` stderr, `claude`/`agy`/`grok` JSON usage) when available. Unknown usage stays unknown.

Use trusted repositories only. File scope is checked **after** generation and before verification. A clone isolates Git history, but npm scripts and local processes can access the host. Do not place secrets in briefs or patches. Keep `runs/` private and remove old clones only after preserving the work. After a crash, confirm no worker is running before removing `runs/.checking`.

## Morning briefing

The local Codex scheduled check runs at 7 AM on this Mac. It uses `./briefing.mts` to find new builder launches in `runs/*/calls.jsonl`. Empty output means there is nothing to summarize. A cancelled batch, a login failure before launch, or a review alone does not count. A failed builder attempt counts. Only when there is new activity, the helper reads all four providers’ current balances for the report. An idle check and the acknowledgment use local files only. After preparing a report, the scheduled check passes the numeric `through` value back as the only argument to record progress in `runs/.briefed`. The schedule itself is device-specific and does not travel with the repository.
