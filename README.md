# Dark Factory

A local command-line queue for small, reviewable changes to [Dark War](https://github.com/kylirh/dark-war). Give it a GitHub issue, a specific outcome and a file or directory scope. It runs one approved job in a separate clone, verifies the result and leaves a patch (and optional browser screenshot) for inspection.

**No recurring model calls, automatic merging or publishing.** GitHub hosts this code and runs offline tests with fake providers. Jobs, logs and credentials stay off GitHub. A live provider receives the prompt and any context its client reads.

## Requirements

- Node.js 24 or newer, Git and npm. No npm install in this repository.
- GitHub CLI (`gh auth status`) for importing issues. The target checkout needs a GitHub remote.
- For live calls, sign in to your chosen native CLI (`codex`, `claude`, or `agy`). Manual work and all checks work without AI subscriptions.
- For optional `--screenshot` verification, Chrome or Chromium (or set `FACTORY_BROWSER`).

Run `node --test factory.test.mts` to check the installation. Run `./factory.mts help` for the command list.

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

## One overnight batch on macOS

Choose one to five fresh, independently approved jobs with exact files. Each gets one builder, with no reviewer, correction or automatic retry. Use `--builder gemini` for Antigravity, `--builder claude` for Claude Code or `--builder codex` for Codex. The first job ID identifies the whole batch. The others run in the listed order, even if other jobs are queued.

```sh
# Replace the IDs with your queued jobs. Choose a time 1 minute to 24 hours ahead.
export FACTORY_GEMINI_MODEL=gemini-4-neon-low
./factory.mts schedule first "$(date -v+1H +%Y-%m-%dT%H:%M)" second third --run-included
./factory.mts status
# To cancel before the batch starts, run ./factory.mts cancel first
cat runs/first/overnight.log
cat runs/first/morning.md
```

The factory checks CLI options and logins at scheduling and again at launch. A local LaunchAgent checks the time at login and at the scheduled minute. Keep the Mac signed in, awake, and the factory idle. A late start is allowed for eight hours. A busy lock prevents execution. Check the log and cancel any pending schedule before reapproving it.

All five slots share one budget. The batch stops on failure, unknown usage, or 50,000 reported tokens by default. For one batch, place `--tokens=N` immediately before `--run-included` when scheduling (1–125,000). This is a soft threshold between sessions. Providers account for cached inputs differently. It cannot enforce subscription limits. Skipped jobs return to prepared and require approval again. The morning report links each attempted job to its checks and patch summary. For historical usage, inspect `runs/*/usage.log`. No server or database is needed.

## Cost, scope and review controls

**The flag is your confirmation that included usage is available.** Verify the account, remaining allowance, provider terms and overage settings before running. Disable paid overages and automatic top-ups. Authentication alone cannot establish remaining quota or guarantee zero charges. There is no automatic provider fallback.

| Approval flag                          | Behavior                                                            |
| -------------------------------------- | ------------------------------------------------------------------- |
| Exact paths or `dir/*` / `dir/**`      | Scope files allowed; sensitive paths always require exact approval  |
| `--builder codex\|claude\|gemini`      | Choose the builder CLI (default: `codex`; shorthand `--claude-builder`, `--gemini-builder`) |
| `--reviewer codex\|claude\|gemini`     | Send the checked patch to an independent reviewer (must differ from builder; shorthand `--review` uses `claude`) |
| `--fix`                                | Allow one extra builder invocation for a failing type check or test |
| `--screenshot`                         | Serve `apps/web/dist` locally and capture `runs/<id>/screenshots/web.png` |

Review and correction are opt-in. A job can invoke at most three CLI sessions. Each session may make multiple model requests. Builder prompts are capped at 6 KB and review packets at 24 KB. These limits exclude instructions and files the provider reads itself. Builder timeout is 15 minutes and review timeout is two minutes.

Changes to GitHub workflows, server, networking, Electron, saves and selected engine files require exact file approval (directory globs cannot authorize them) and trigger a review hold even without a paid call. Inspect `evidence.md` and any findings yourself. A review never grants merge permission.

For Gemini (`agy`) builds or reviews, check `agy login --status` and `agy usage`, disable credit overages, and export `FACTORY_GEMINI_MODEL` with a Gemini ID from `agy models` (e.g. `gemini-4-neon-medium`). You can also preview a packet without running it via `./factory.mts agent docs-1 gemini`.

## Subscription reserves

Run `node quota.mts` to read current five-hour and weekly percentages without a generation request. Live builders, corrections and reviewers check their own provider again immediately before launch. The factory skips a provider with **30% or less weekly** or **under 20% five-hour** remaining, or with unavailable limits. It logs the decision in the job's `quota.jsonl`. Scheduled skips leave the other independent jobs eligible. A failed login or missing usage after a launch still stops the batch. Use a fresh job to retry skipped work.

- Codex reads the ChatGPT account's Codex limits through its app server. The factory requires confirmation that no credits are available.
- Claude Code uses its interactive `/usage` display through macOS Expect in the already trusted sibling Dark War directory. The reader requests a full redraw after loading and requires explicit confirmation that usage credits are off. A trust prompt, UI change or unavailable display can cause a skip.
- Antigravity reads the Gemini Models group from `agy usage --json`. Factory sessions set `useG1Credits` to false. The full builder or review prompt is passed as one `-p` argument. Local process listings may expose that argument, so keep secrets out of briefs and review evidence.

No automatic purchases, account changes or fallback providers. These are start checks. An active session or simultaneous personal use can cross a reserve. Keep account-level automatic reload disabled separately.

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
- `calls.jsonl` records invocation starts and modes. `usage.log` records elapsed time, exit status and reported tokens parsed from each provider (`codex` stderr, `claude`/`agy` JSON usage) when available. Unknown usage stays unknown.

Use trusted repositories only. File scope is checked **after** generation and before verification. A clone isolates Git history, but npm scripts and local processes can access the host. Do not place secrets in briefs or patches. Keep `runs/` private and remove old clones only after preserving the work. After a crash, confirm no worker is running before removing `runs/.checking`.

## Morning briefing

The local Codex scheduled check runs at 7 AM on this Mac. It uses `./briefing.mts` to find new builder launches in `runs/*/calls.jsonl`. Empty output means there is nothing to summarize. A cancelled batch, a login failure before launch, or a review alone does not count. A failed builder attempt counts. Only when there is new activity, the helper reads all three providers’ current balances for the report. An idle check and the acknowledgment use local files only. After preparing a report, the scheduled check passes the numeric `through` value back as the only argument to record progress in `runs/.briefed`. The schedule itself is device-specific and does not travel with the repository.
