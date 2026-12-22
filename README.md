# Dark Factory

One local job at a time for a trusted Dark War checkout. Use Node 24+ and Git. No package install is needed here. Nothing runs on a timer. A job has its own clone, no push remote, a short brief, a check log and an optional model handoff. The original working tree is never a worker's checkout.

## Run one task

From this directory, choose a committed revision. Uncommitted source changes stay out of the clone.

```sh
./factory.mts new garden ../dark-war "$(git -C ../dark-war rev-parse HEAD)" "Fix the approved garden regression"
./factory.mts brief garden
```

Fill in the observable result and one adjacent behavior in `runs/garden/brief.md`. Work directly in `runs/garden/work` with your current session to avoid paying for duplicate context. Use a separate builder only when useful.

```sh
./factory.mts agent garden codex
./factory.mts check garden
./factory.mts review garden
./factory.mts status
```

The agent command previews the prompt for free. The check command runs a clean install, both TypeScript checks, unit and tooling tests, both builds and Git whitespace validation. It stops at the first failure. Each check has a ten-minute timeout. See `runs/garden/checks.log` for timings and output. The last run replaces the log. Status reports `recheck` if the nonignored source tree changed. Review shows tracked changes and lists untracked files. Inspect new files separately. Playtest manually before accepting. Merge, publishing and cleanup are always manual.

## Optional agents

Only append `--run-included` after checking the prompt, remaining allowance, subscription terms, and that paid overages and automatic top-ups are off. The flag is your confirmation. A native login check cannot prove whether the provider will charge for overages. If uncertain, use preview only. Never put secrets in briefs or evidence.

- Codex runs one ephemeral workspace-write session on the local clone. No automatic retry. The initial brief is capped at 6 KB. Additional file reads and model reasoning still count.
- For a risky change, put a short selected diff and test results in `runs/garden/evidence.md`. Preview with `./factory.mts agent garden claude`. Claude reviews the supplied text with tools and MCP disabled. The combined prompt is capped at 24 KB.
- For visual questions, `./factory.mts agent garden gemini` prepares a manual handoff. Attach the relevant screenshot in Gemini. No Google CLI or API key is required.

Provider invocations are recorded in `calls.jsonl` and timestamped local logs. A call count is not a quota meter. Approval applies to one invocation. Jobs and logs are ignored by Git. Use trusted code only. Git isolation does not sandbox npm scripts. After an interrupted run, check for active children before clearing a leftover `runs/.checking` lock. Keep only the clones you need after reviewing and preserving changes.

Run `node --test factory.test.mts` for an isolated self-test with fake provider commands.
