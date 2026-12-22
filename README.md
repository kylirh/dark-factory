# Dark Factory

A local command-line queue for small, reviewable changes to [Dark War](https://github.com/kylirh/dark-war). Give it a GitHub issue, a specific outcome and an exact list of files. It runs one approved job in a separate clone, verifies the result and leaves a patch for inspection.

**Local by default. No recurring model calls, automatic merging or publishing.** GitHub hosts this code and runs offline tests with fake providers. Jobs, logs and credentials stay off GitHub. A live provider receives the prompt and any context its client reads.

## Requirements

- Node.js 24 or newer, Git and npm. No npm install in this repository.
- GitHub CLI (`gh auth status`) for importing issues. The target checkout needs a GitHub remote.
- For live calls, sign in to your chosen native CLI. Manual work and all checks work without AI subscriptions.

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
```

An empty queue exits without calling a provider. Running another job requires another explicit invocation. Each job uses the base captured at import. Refresh dependent tasks from a new checkout after their prerequisites land.

## One overnight job on macOS

After previewing an approved Codex job, choose a local time between one minute and 24 hours ahead. This example schedules tomorrow at 1 AM if it falls in that window.

```sh
./factory.mts schedule docs-1 "$(date -v+1d +%Y-%m-%dT01:00)" --run-included
./factory.mts status
# To withdraw before it starts
# ./factory.mts cancel docs-1
```

Scheduling removes the job from `next`. Cancellation returns it to `prepared`. The Mac's calendar service checks the exact approval and time at login and at the scheduled minute. The initial `waiting` entry in `runs/docs-1/overnight.log` confirms loading without starting a model. Keep the Mac awake and signed in for an on-time start. A wake or login less than eight hours late can still start the job. After that it expires.

Only one low-effort Codex session is allowed per schedule. No correction, reviewer, fallback or automatic retry. Keep the factory, Node and CLI in place and leave the queue idle at the start time. A busy lock stops the attempt. Inspect `overnight.log`, `report.md` and `./factory.mts review docs-1` in the morning. If the timer was blocked, check status and cancel any pending schedule before preparing a fresh attempt.

## Cost and review controls

**The flag is your confirmation that included usage is available.** Verify the account, remaining allowance, provider terms and overage settings before running. Disable paid overages and automatic top-ups. Authentication alone cannot establish remaining quota or guarantee zero charges. There is no automatic provider fallback.

| Approval               | Behavior                                                            |
| ---------------------- | ------------------------------------------------------------------- |
| Exact files only       | One Codex builder on low effort                                     |
| Add `--claude-builder` | Use Claude Code instead, with file tools only                       |
| Add `--fix`            | Allow one extra builder invocation for a failing type check or test |
| Add `--review`         | Send the checked patch to Claude for review after a Codex build     |

Review and correction are opt-in. A job can invoke at most three CLI sessions. Each session may make multiple model requests. Builder prompts are capped at 6 KB and review packets at 24 KB. These limits exclude instructions and files the provider reads itself. Builder timeout is 15 minutes and review timeout is two minutes.

Changes to server, networking, Electron, saves and selected engine files trigger a review hold even without a paid call. Inspect `evidence.md` and any findings yourself. A review never grants merge permission.

For optional Gemini review, preview `./factory.mts agent docs-1 gemini` after preparing `runs/docs-1/evidence.md`. You can paste that packet into Gemini and attach screenshots. For live CLI review, install [Antigravity CLI](https://antigravity.google/docs/cli/reference/), check `agy login --status` and `agy usage`, disable credit overages, export `FACTORY_GEMINI_MODEL` with a Gemini ID from `agy models`, then append `--run-included`. This adapter has only been tested with a CLI double.

## Use fewer tokens

For a small task, use the existing chat session or edit the isolated clone yourself. Skip approval and model execution entirely.

```sh
./factory.mts new local-1 ../dark-war "$(git -C ../dark-war rev-parse HEAD)" "Describe the scoped change"
# Work in runs/local-1/work
./factory.mts check local-1
./factory.mts review local-1
```

The first live [#503 run](https://github.com/kylirh/dark-war/commit/5ae7bfef) took 47 seconds including checks. One Codex invocation reported 17,934 tokens for a small test. It needed no review or retry. This is one observation, not a quota estimate or proof of savings.

## Verification and recovery

The Dark War check sequence is `npm ci`, `npm run type-check`, `npm test`, `npm run build:ts`, `npm run build:web` and `git diff --check`. Each step has a ten-minute timeout. During manual iteration, `./factory.mts check ID --skip-install` skips `npm ci` when `node_modules` already exists and `package-lock.json` is unchanged since the last full check; queued runs always run `npm ci`. The runner uses a temporary Git index to include nonignored new files. A changed source tree invalidates the previous check result. Status reports `recheck` until you verify it again.

- `ready-for-inspection` means automated checks passed. Playtest relevant scenarios, inspect the diff and confirm the checked tree in `job.json` matches the intended commit before integrating.
- `review-required` means a human should inspect the sensitive patch and any independent review findings.
- `blocked` preserves partial work. Read `report.md`, `checks.log` and the provider logs. Repair manually and use `check`, or prepare a fresh job. The runner never retries authentication, provider errors or failed builds.
- `calls.jsonl` records invocation starts. `usage.log` records elapsed time, exit status and reported tokens when available. Unknown usage stays unknown.

Use trusted repositories only. File scope is checked **after** generation and before verification. A clone isolates Git history, but npm scripts and local processes can access the host. Do not place secrets in briefs or patches. Keep `runs/` private and remove old clones only after preserving the work. After a crash, confirm no worker is running before removing `runs/.checking`.
