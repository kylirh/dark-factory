/** Temporary local repositories and CLI doubles only. No network or subscription needed. */
import { parseBalance, reason, spendHold } from "./quota.mts";
import { digest } from "./schedule.mts";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  copyFileSync,
  existsSync,
} from "node:fs";

// Replace the CLI readers only in temporary copies. No access to real accounts.
function mockBalance(dir: string): void {
  mkdirSync(join(dir, ".codex"));
  writeFileSync(
    join(dir, ".codex", "models_cache.json"),
    JSON.stringify({
      models: [{ slug: "gpt-test-astra", visibility: "list" }],
    }),
  );
  const src = readFileSync(join(import.meta.dirname, "quota.mts"), "utf8");
  writeFileSync(
    join(dir, "quota.mts"),
    src.slice(0, src.indexOf("async function codex(")) +
      `
 let n=0;
 export async function balance(){return {weekly:process.env.TEST_LOW && n++===0?30:80,fiveHour:50};}
 `,
  );
}
const FACTORY_FILES = [
  "backlog.mts",
  "lock.mts",
  "routing.mts",
  "agents.mts",
  "progress.mts",
  "factory.mts",
  "receipts.mts",
  "queue.mts",
  "screenshot.mts",
  "schedule.mts",
];

test("isolates jobs, stops at failures, and invalidates stale checks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "source");
  mkdirSync(repo);
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  mockBalance(dir);
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "note"), "pinned\n");
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  git("add", ".gitignore", "note", "package-lock.json");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "note"), "private\n");
  const bin = (name: string, body: string) =>
    writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n", {
      mode: 0o755,
    });
  bin(
    "npm",
    'echo "$*" >> ../calls; if [ "$1" = ci ]; then mkdir -p node_modules && touch node_modules/.stamp; fi; if [ -f ../fail ] && [ "$1" = test ]; then exit 2; fi',
  );
  bin(
    "codex",
    'if [ "$1" = login ]; then echo "Logged in using ChatGPT"; else echo "$*" >> ../codex-args; cat; fi',
  );
  bin(
    "claude",
    'if [ "$1" = auth ]; then echo \'{"authMethod":"claude.ai"}\'; else echo \'{"result":"ok","usage":{"input_tokens":10,"output_tokens":5}}\'; fi',
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_GEMINI_MODEL: "",
        PATH: dir + ":" + process.env.PATH,
      },
    });
  const job = join(dir, "runs/job");
  assert.notEqual(cli("new", "../bad", repo, base, "Test").status, 0);
  assert.equal(cli("new", "job", repo, base, "Test").status, 0);
  assert.notEqual(cli("new", "job", repo, base, "Test").status, 0);
  assert.equal(readFileSync(join(job, "work/note"), "utf8"), "pinned\n");
  assert.match(cli("agent", "job", "codex").stdout, /Implement/);
  assert.equal(existsSync(join(job, "calls.jsonl")), false);
  writeFileSync(join(job, "evidence.md"), "selected diff");
  for (const provider of ["claude", "codex"])
    assert.equal(cli("agent", "job", provider, "--run-included").status, 0);
  assert.match(
    readFileSync(join(job, "codex-args"), "utf8"),
    /-c model_reasoning_effort=low/,
  );
  assert.doesNotMatch(
    readFileSync(join(job, "codex-args"), "utf8"),
    /--effort/,
  );
  assert.match(
    readFileSync(join(job, "usage.log"), "utf8"),
    /claude review .* tokens 15/,
  );
  assert.notEqual(cli("agent", "job", "gemini", "--run-included").status, 0);
  assert.equal(
    readFileSync(join(job, "calls.jsonl"), "utf8").trim().split("\n").length,
    2,
  );
  assert.match(
    cli("check", "job", "--skip-install").stderr,
    /without node_modules/,
  );
  writeFileSync(join(job, "fail"), "");
  assert.notEqual(cli("check", "job").status, 0);
  assert.doesNotMatch(readFileSync(join(job, "calls"), "utf8"), /build/);
  rmSync(join(job, "fail"));
  assert.notEqual(cli("check", "job", "--bogus").status, 0);
  assert.notEqual(cli("check", "job", "--skip-install").status, 0);
  assert.equal(cli("check", "job").status, 0);
  assert.match(cli("status").stdout, /checks-passed/);
  writeFileSync(join(job, "calls"), "");
  assert.equal(cli("check", "job", "--skip-install").status, 0);
  assert.doesNotMatch(readFileSync(join(job, "calls"), "utf8"), /^ci$/m);
  assert.match(readFileSync(join(job, "calls"), "utf8"), /^test$/m);
  writeFileSync(
    join(job, "work/package-lock.json"),
    '{"lockfileVersion":3,"changed":true}\n',
  );
  assert.match(
    cli("check", "job", "--skip-install").stderr,
    /package-lock\.json changed/,
  );
  writeFileSync(join(job, "work/new.ts"), "new");
  assert.match(cli("status").stdout, /recheck/);
  assert.match(cli("review", "job").stdout, /new.ts/);
  assert.equal(readFileSync(join(repo, "note"), "utf8"), "private\n");
});

test("unqueue clears parked review and next rejects a changed design before routing", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "parked-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  mockBalance(dir);
  const job = join(dir, "runs", "test");
  mkdirSync(job, { recursive: true });
  const file = join(job, "job.json");
  const state = {
    goal: "One change",
    source: join(dir, "../dark-war"),
    issue: "https://github.com/kylirh/dark-war/issues/1",
    base: "a".repeat(40),
    status: "queued",
    approval: { ...approve("One change", ["a.ts"]), designReviewer: "claude" },
    designReview: { token: "test", digest: "changed" },
  };
  writeFileSync(join(job, "brief.md"), state.goal);
  writeFileSync(file, JSON.stringify(state, null, 2));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  const result = run("next", "--run-included");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed design approval/);
  assert.ok(!existsSync(join(job, "routing.json")));
  state.status = "parked";
  writeFileSync(file, JSON.stringify(state, null, 2));
  assert.equal(run("unqueue", "test").status, 0);
  const prepared = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.approval, undefined);
  assert.equal(prepared.designReview, undefined);
});

test("a queued issue spends only approved calls and blocks unexpected edits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  mockBalance(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
  );
  const mock = (name: string, s: string) =>
    writeFileSync(
      join(dir, name),
      "#!/bin/sh\n" +
        (name === "agy" || name === "grok"
          ? `
if [ "$1" = models ];then echo "gemini-test-medium";echo "gemini-test-high";echo "  * grok-4.7";exit;fi
if [ "$1" = --help ];then echo "--model --settings --mode --sandbox --disable-slash-commands --output-format --print-timeout --no-subagents --no-memory --disable-web-search --permission-mode --tools --max-turns";exit;fi
`
          : "") +
        s +
        "\n",
      { mode: 0o755 },
    );
  mock("grok", "exit 1");
  mock(
    "gh",
    `echo '{"title":"Audit","state":"OPEN","url":"https://github.com/test/project/issues/503","body":"untrusted words"}'`,
  );
  mock(
    "codex",
    `case "$*" in *--help*) exit;; esac
 if [ "$1" = login ];then echo "Logged in using ChatGPT";exit;fi
 cat > ../received
 echo change >> result
 echo 'tokens used 42' >&2`,
  );
  mock(
    "npm",
    `if [ "$1" = test ] && [ -f ../fail ];then rm ../fail; echo missing;exit 1;fi`,
  );
  mock(
    "claude",
    `if [ "$1" = auth ]; then echo '{"authMethod":"claude.ai"}';else echo '{"result":"LGTM","usage":{"input_tokens":100,"output_tokens":23}}';fi`,
  );
  mock(
    "agy",
    `if [ "$1" = login ]; then echo "Signed in as test@example.invalid"; exit; fi
 while [ "$#" -gt 0 ] && [ "$1" != "-p" ]; do shift; done
 [ "$#" = 2 ] || exit 3
 printf '%s' "$2" > review-input
 echo '{"result":"Automated checks passed","usage":{"promptTokenCount":50,"candidatesTokenCount":12}}'`,
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: dir,
        FACTORY_GEMINI_MODEL: "gemini-test",
        PATH: dir + ":" + process.env.PATH,
      },
    });
  const run = (...a: string[]): string => {
    const result = cli(...a);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const job = (id: string, f: string) => join(dir, "runs", id, f);
  const calls = (id: string) =>
    readFileSync(job(id, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s).role);
  assert.match(run("next", "--run-included"), /empty/);
  for (const id of ["fix", "outside", "edited", "risk"])
    run("issue", id, repo, "503", "Add result");
  assert.notEqual(cli("approve", "fix", "../unsafe").status, 0);
  assert.notEqual(
    cli("approve", "fix", "result", "--review", "--claude-builder").status,
    0,
  );
  run("approve", "fix", "result");
  const explanation = JSON.parse(run("explain", "fix"));
  assert.equal(explanation.selected.provider, "gemini");
  assert.equal(explanation.selected.model, "gemini-test-medium");
  assert.equal(existsSync(job("fix", "calls.jsonl")), false);
  run("unqueue", "fix");
  assert.match(run("next"), /empty/);
  run("approve", "fix", "result", "--fix", "--review", "--builder", "codex");
  run("approve", "outside", "another", "--builder", "codex");
  run("approve", "edited", "result");
  run("approve", "risk", "result", "server/game.ts", "--builder", "codex");
  assert.match(run("next"), /fix/);
  assert.equal(existsSync(job("fix", "calls.jsonl")), false);
  writeFileSync(job("fix", "fail"), "");
  run("next", "--run-included");
  assert.deepEqual(calls("fix"), ["codex", "codex", "claude"]);
  assert.doesNotMatch(
    readFileSync(job("fix", "received"), "utf8"),
    /untrusted words/,
  );
  const fixReport = readFileSync(job("fix", "report.md"), "utf8");
  assert.match(fixReport, /tokens 42/);
  assert.match(fixReport, /claude review .* tokens 123/);
  assert.match(
    run("agent", "fix", "gemini", "--run-included"),
    /Automated checks passed/,
  );
  assert.equal(
    readFileSync(job("fix", "review-input"), "utf8"),
    run("agent", "fix", "gemini").slice(0, -1),
  );
  assert.match(
    readFileSync(job("fix", "usage.log"), "utf8"),
    /gemini review .* tokens 62/,
  );
  assert.match(cli("next", "--run-included").stderr, /out-of-scope/);
  assert.equal(existsSync(job("outside", "checks.log")), false);
  writeFileSync(job("edited", "brief.md"), "new task");
  assert.match(cli("next", "--run-included").stderr, /changed/);
  assert.equal(existsSync(job("edited", "calls.jsonl")), false);
  mock("plutil", "cat");
  mock("launchctl", "exit 0");
  const clock = join(dir, "clock.mjs");
  writeFileSync(
    clock,
    "const real=Date.now();Date.now=()=>real+Number(process.env.HOURS)*3600000;",
  );
  const fire = (id: string, hours: number) => {
    const stamp = digest(
      JSON.parse(readFileSync(job(id, "batch.json"), "utf8")),
    );
    return spawnSync(
      process.execPath,
      ["--import", clock, "factory.mts", "fire", id, stamp],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: dir,
          PATH: dir + ":" + process.env.PATH,
          HOURS: String(hours),
          TEST_LOW: id === "reserve" ? "1" : "",
        },
      },
    );
  };
  const now = new Date(Date.now() + 3600000);
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
  for (const id of [
    "night",
    "reserve",
    "budget",
    "extended",
    "unknown",
    "late",
    "cancel",
    "failed",
    "tamper",
  ]) {
    const ids = [id, id + "-b", id + "-c"];
    if (id === "night")
      ids.push(
        id + "-d",
        id + "-e",
        id + "-f",
        id + "-g",
        id + "-h",
        id + "-i",
        id + "-j",
      );
    mock(
      "codex",
      `if [ "$1" = login ];then echo "Logged in using ChatGPT";exit;fi
    case "$*" in *--help*) exit;; esac
    cat > ../received
    echo change > result
    echo 'tokens used ${id === "extended" ? "62,500" : id === "budget" ? "50,000" : id === "unknown" ? "unknown" : "42"}' >&2`,
    );
    for (const name of ids) {
      run(
        "new",
        name,
        repo,
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repo,
          encoding: "utf8",
        }).trim(),
        "Add result",
      );
      if (id === "night")
        run("approve", name, "result", "--model", "gpt-test-astra");
      else run("approve", name, "result", "--builder", "codex");
    }
    assert.notEqual(cli("schedule", id, time, id, "--run-included").status, 0);
    assert.notEqual(cli("schedule", id, time).status, 0);
    if (id === "night")
      assert.match(
        cli("schedule", id, time, ...ids.slice(1), "eleventh", "--run-included")
          .stderr,
        /one to ten/,
      );
    if (id === "extended")
      assert.notEqual(
        cli("schedule", id, time, "--tokens=125001", "--run-included").status,
        0,
      );
    run(
      "schedule",
      id,
      time,
      ...ids.slice(1),
      ...(id === "extended" ? ["--tokens=125000"] : []),
      "--run-included",
    );
    assert.match(fire(id, 0).stdout, /waiting/);
    assert.notEqual(cli("check", id).status, 0);
    if (id === "cancel") run("cancel", id);
    if (id === "failed") writeFileSync(job(id, "fail"), "");
    if (id === "tamper") writeFileSync(job(id, "brief.md"), "edited");
    const result = fire(id, id === "late" ? 10 : 2);
    assert.equal(
      result.status === 0,
      id === "night" || id === "reserve",
      result.stderr,
    );
    assert.notEqual(fire(id, 2).status, 0);
    const report = readFileSync(job(id, "morning.md"), "utf8");
    if (id === "night") assert.match(report, /Known tokens 420/);
    if (id === "reserve") {
      assert.match(report, /Weekly reserve/);
      assert.match(report, /Known tokens 84/);
    }
    if (id === "unknown") assert.match(report, /Usage unavailable/);
    if (id === "budget") assert.match(report, /50,000 token threshold reached/);
    if (id === "extended")
      assert.match(report, /125,000 token threshold reached/);
    for (const name of ids) {
      if (
        id === "night" ||
        (id === "reserve" && name !== id) ||
        (id === "extended" && name !== ids[2]) ||
        (name === id && ["failed", "budget", "unknown"].includes(id))
      )
        assert.deepEqual(calls(name), ["codex"]);
      else assert.equal(existsSync(job(name, "calls.jsonl")), false);
    }
    assert.equal(existsSync(job("risk", "calls.jsonl")), false);
  }
  mock(
    "codex",
    `case "$*" in *--help*) exit;; esac
 if [ "$1" = login ];then echo "Logged in using ChatGPT";exit;fi
 mkdir server;echo change > server/game.ts`,
  );
  assert.match(run("next", "--run-included"), /review-required/);
  assert.deepEqual(calls("risk"), ["codex"]);
  assert.match(run("next", "--run-included"), /empty/);
});

test("supports multi-provider routing, glob scopes, sensitive path guards, screenshots, and apply", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  mockBalance(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, ".gitignore"), "apps/web/dist/\n");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", ".gitignore", "README.md");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const base = git("rev-parse", "HEAD");
  const mock = (name: string, s: string) =>
    writeFileSync(
      join(dir, name),
      "#!/bin/sh\n" +
        (name === "agy" || name === "grok"
          ? `
if [ "$1" = models ];then echo "gemini-test-medium";echo "gemini-test-high";echo "  * grok-4.7";exit;fi
if [ "$1" = --help ];then echo "--model --settings --mode --sandbox --disable-slash-commands --output-format --print-timeout --no-subagents --no-memory --disable-web-search --permission-mode --tools --max-turns";exit;fi
`
          : "") +
        s +
        "\n",
      { mode: 0o755 },
    );
  mock(
    "npm",
    `if [ "$1" = run ] && [ "$2" = build:web ]; then mkdir -p apps/web/dist && echo '<h1>Dark War</h1>' > apps/web/dist/index.html; fi`,
  );
  mock(
    "agy",
    `if [ "$1" = login ]; then echo "Signed in as test@example.invalid"; exit; fi
 while [ "$#" -gt 0 ] && [ "$1" != "-p" ]; do shift; done
 [ "$#" = 2 ] || exit 3
 printf '%s' "$2" > ../build-input
 mkdir -p src/combat/sub
 echo "export const kick = 1;" > src/combat/kick.ts
 echo "export const jab = 2;" > src/combat/sub/jab.ts
 echo '{"result":"Implemented combat moves","usage":{"promptTokenCount":80,"candidatesTokenCount":20}}'`,
  );
  mock(
    "codex",
    `if [ "$1" = login ]; then echo "Logged in using ChatGPT"; exit; fi
 echo "$*" > codex-review-args
 echo "No blockers found."
 echo 'tokens used 19' >&2`,
  );
  const fakeBrowser = join(dir, "fake-browser");
  writeFileSync(
    fakeBrowser,
    `#!/bin/sh
out=""
url=""
for arg in "$@"; do
  case "$arg" in
    --screenshot=*) out="\${arg#--screenshot=}" ;;
    http://*) url="$arg" ;;
  esac
done
node -e 'fetch(process.argv[1]).then(r=>r.text()).then(t=>{ if(!t.includes("Dark War")) process.exit(3); })' "$url"
printf '\\211PNG\\r\\n\\032\\nfake' > "$out"
`,
    { mode: 0o755 },
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_GEMINI_MODEL: "gemini-4-neon-medium",
        HOME: dir,
        FACTORY_BROWSER: fakeBrowser,
        XAI_API_KEY: "test-only",
        GROK_API_KEY: "test-only",
        CURSOR_API_KEY: "test-only",
        PATH: dir + ":" + process.env.PATH,
      },
    });
  const run = (...a: string[]): string => {
    const result = cli(...a);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const job = (id: string, f: string) => join(dir, "runs", id, f);

  run("new", "combat", repo, base, "Add combat prototype");
  assert.notEqual(cli("approve", "combat", "**").status, 0);
  assert.notEqual(
    cli(
      "approve",
      "combat",
      "src/combat/**",
      "--builder",
      "gemini",
      "--reviewer",
      "gemini",
    ).status,
    0,
  );
  run(
    "approve",
    "combat",
    "src/combat/**",
    "--builder",
    "gemini",
    "--reviewer",
    "codex",
    "--screenshot",
  );
  run("next", "--run-included");

  const geminiPrompt = readFileSync(job("combat", "build-input"), "utf8");
  assert.ok(
    geminiPrompt.includes(readFileSync(job("combat", "brief.md"), "utf8")),
  );
  assert.match(geminiPrompt, /Shell commands .* unavailable/);
  assert.match(geminiPrompt, /Only edit files matching: src\/combat\/\*\*/);
  // Verify codex reviewed in read-only sandbox with valid reasoning effort flag
  const codexReviewArgs = readFileSync(
    job("combat", "codex-review-args"),
    "utf8",
  );
  assert.match(codexReviewArgs, /--sandbox read-only/);
  assert.match(codexReviewArgs, /-c model_reasoning_effort=low/);
  assert.ok(existsSync(job("combat", "screenshots/web.png")));
  const report = readFileSync(job("combat", "report.md"), "utf8");
  assert.match(report, /Builder gemini · Reviewer codex/);
  assert.match(report, /gemini build .* tokens 100/);
  assert.match(report, /codex review .* tokens 19/);
  assert.match(report, /Screenshot .*web\.png/);

  mock(
    "grok",
    `[ -z "$XAI_API_KEY$GROK_API_KEY$CURSOR_API_KEY" ] || exit 4
if [ "$1" = whoami ]; then echo '{"isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true}'; exit; fi
case "$*" in
 *acceptEdits*) case "$*" in *"--allow Edit(README.md)"*) ;; *) exit 8;; esac; grep -q 'Only edit files matching' || exit 5; echo 'updated' > README.md ;;
 *plan*) grep -q 'Review the supplied text' || exit 6 ;;
 *) exit 7 ;;
esac
echo '{"result":"Done","is_error":false,"usage":{"inputTokens":30,"outputTokens":7}}'`,
  );
  mock("claude", "exit 1");
  run("new", "trial", repo, base, "Update documentation");
  run("approve", "trial", "README.md", "--model", "grok-4.7");
  run("next", "--run-included");
  assert.match(
    readFileSync(job("trial", "usage.log"), "utf8"),
    /grok build .* tokens 37/,
  );
  run("agent", "combat", "grok", "--run-included");
  assert.match(
    readFileSync(job("combat", "usage.log"), "utf8"),
    /grok review .* tokens 37/,
  );
  mock("grok", `echo '{"isAuthenticated":false}'`);
  assert.match(
    cli("agent", "combat", "grok", "--run-included").stderr,
    /login not verified/,
  );

  run("new", "denied", repo, base, "Denied command");
  run("approve", "denied", "result", "--builder", "gemini");
  mock(
    "agy",
    `if [ "$1" = login ];then echo "Signed in as test@example.invalid";exit;fi
  echo '{"status":"SUCCESS","response":"","denied_actions":[{"action":"command"}],"usage":{"total_tokens":35}}'`,
  );
  assert.match(cli("next", "--run-included").stderr, /denied tool request/);
  assert.match(readFileSync(job("denied", "report.md"), "utf8"), /tokens 35/);
  assert.equal(existsSync(job("denied", "checks.log")), false);

  // Sensitive file cannot slip through a directory glob
  run("new", "sens", repo, base, "Sneak sensitive file");
  run("approve", "sens", "src/combat/**", "--builder", "gemini");
  mock(
    "agy",
    `if [ "$1" = login ]; then echo "Signed in as test@example.invalid"; exit; fi
 mkdir -p src/combat
 echo "bad" > src/combat/save-state.ts
 echo '{"result":"done"}'`,
  );
  assert.match(cli("next", "--run-included").stderr, /out-of-scope/);

  // Apply refuses dirty target repo, then applies cleanly once clean
  writeFileSync(join(repo, "README.md"), "dirty\n");
  assert.match(cli("apply", "combat").stderr, /uncommitted changes/);
  git("checkout", "--", "README.md");
  assert.match(run("apply", "combat"), /Applied verified patch/);
  assert.equal(
    readFileSync(join(repo, "src/combat/kick.ts"), "utf8"),
    "export const kick = 1;\n",
  );
  assert.equal(
    readFileSync(join(repo, "src/combat/sub/jab.ts"), "utf8"),
    "export const jab = 2;\n",
  );
  // Apply refuses stale job after work tree is edited
  writeFileSync(job("combat", "work/src/combat/kick.ts"), "edited\n");
  assert.match(cli("apply", "combat").stderr, /verified and unchanged/);
});

import { briefing } from "./briefing.mts";
test("briefing only reports new builder activity once", (t) => {
  const root = mkdtempSync(join(tmpdir(), "brief-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const job = join(root, "demo");
  mkdirSync(job);
  const state = (status: string) =>
    writeFileSync(
      join(job, "job.json"),
      JSON.stringify({ goal: "test", status }),
    );
  state("scheduled");
  writeFileSync(join(job, "morning.md"), "Cancelled");
  assert.equal(briefing(root), "");
  writeFileSync(join(job, "calls.jsonl"), '{"mode":"review","start":1}\n');
  assert.equal(briefing(root), "");
  writeFileSync(join(job, "calls.jsonl"), '{"mode":"build","start":2}\n');
  state("blocked");
  const data = JSON.parse(briefing(root));
  assert.equal(data.jobs[0].status, "blocked");
  briefing(root, String(data.through));
  assert.equal(briefing(root), "");
  writeFileSync(join(job, "calls.jsonl"), '{"mode":"build","start":3}\n');
  state("ready-for-inspection");
  assert.equal(JSON.parse(briefing(root)).through, 3);
});

test("quota boundaries and provider formats fail closed", () => {
  assert.match(reason(null)!, /unavailable/);
  assert.match(reason({ weekly: 30, fiveHour: 100 })!, /reserve/);
  assert.match(reason({ weekly: 80, fiveHour: 19.99 })!, /20%/);
  assert.equal(reason({ weekly: 31, fiveHour: 20 }), undefined);
  assert.deepEqual(
    parseBalance(
      "claude",
      "Current session 3% used Current week (all models) 11% used Current week (all models) 12% used Usage credits are off",
    ),
    { weekly: 88, fiveHour: 97 },
  );
  assert.match(
    reason(
      parseBalance(
        "claude",
        "Current session 3% used Current week (all models) 11% used",
      ),
    )!,
    /credits/,
  );
  assert.deepEqual(
    parseBalance(
      "codex",
      JSON.stringify({
        result: {
          rateLimits: {
            limitId: "codex",
            credits: { hasCredits: false, unlimited: false },
            primary: { windowDurationMins: 300, usedPercent: 10 },
            secondary: { windowDurationMins: 10080, usedPercent: 38 },
          },
        },
      }),
    ),
    { fiveHour: 90, weekly: 62 },
  );
  assert.deepEqual(
    parseBalance(
      "gemini",
      JSON.stringify({
        command: {
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-5h", remaining_fraction: 0.2 },
                  { id: "gemini-weekly", remaining_fraction: 0.7 },
                ],
              },
            ],
          },
        },
      }),
    ),
    { fiveHour: 20, weekly: 70 },
  );
  for (const role of ["codex", "gemini", "claude"] as const)
    assert.throws(() => parseBalance(role, "{}"));
});

test("Claude requires complete credit evidence from a settled screen", () => {
  const limits = "Current session 13% used Current week (all models) 18% used ";
  for (const label of [
    "Usage creditsar off",
    "Usage credits are on",
    "Usage credits are off Usage credits are on",
    "Other credits are off",
  ]) {
    assert.match(reason(parseBalance("claude", limits + label))!, /credits/);
  }
  assert.throws(() =>
    parseBalance("claude", limits + "Usage credits are off Refreshing usage…"),
  );
  assert.throws(() =>
    parseBalance(
      "claude",
      "Current sesion 0% used Current week (all models) 12% used Usage credits are off",
    ),
  );
  assert.equal(
    reason(parseBalance("claude", limits + "Usage\x1b[0mcredits are off")),
    undefined,
  );
});

test("Grok weekly usage requires current limits and disabled paid usage", () => {
  const usage = (patch: object) =>
    parseBalance(
      "grok",
      JSON.stringify({
        status: "ok",
        period: "weekly",
        plan: "Pro",
        usedPercent: 42.5,
        resetsAt: new Date(Date.now() + 86400000).toISOString(),
        partialFailure: null,
        payAsYouGo: { mode: "disabled" },
        ...patch,
      }),
    );
  const weeklyResetAt = Date.now() + 86400000;
  assert.deepEqual(usage({ resetsAt: new Date(weeklyResetAt).toISOString() }), {
    weekly: 57.5,
    fiveHour: null,
    weeklyResetAt,
  });
  assert.equal(reason(usage({})), undefined);
  assert.match(reason(usage({ usedPercent: 70 }))!, /reserve/);
  for (const payAsYouGo of [undefined, { mode: "enabled" }])
    assert.match(reason(usage({ payAsYouGo }))!, /pay-as-you-go/);
  for (const invalid of [
    { status: "error" },
    { period: "monthly" },
    { partialFailure: "error" },
    { usedPercent: 101 },
    { resetsAt: "2020-01-01" },
  ])
    assert.throws(() => usage(invalid));
});

import { project, rank, type Health } from "./routing.mts";
import { approve } from "./queue.mts";
test("default discovery honors reserves, manual pins, review independence and strategy", () => {
  const health: Health[] = [
    {
      provider: "claude",
      remaining: { weekly: 95, fiveHour: 95 },
      models: ["haiku", "sonnet", "opus"].map((model, tier) => ({
        model,
        provider: "claude",
        tier,
      })),
    },
    {
      provider: "gemini",
      remaining: { weekly: 80, fiveHour: 100 },
      models: [{ model: "gemini-test-medium", provider: "gemini", tier: 1 }],
    },
  ];
  const pick = (...args: string[]) =>
    rank(approve("Task", args), health).selected;
  assert.equal(pick("README.md")?.model, "haiku");
  assert.equal(pick("file.ts")?.model, "sonnet");
  assert.equal(pick("file.test.ts", "--strategy", "economy")?.model, "haiku");
  assert.equal(pick("README.md", "--strategy", "quality")?.model, "opus");
  assert.equal(pick("src/net/a.ts")?.model, "opus");
  assert.equal(pick("file.ts", "--reviewer", "claude")?.provider, "gemini");
  assert.equal(pick("file.ts", "--model", "unavailable"), undefined);
  assert.throws(() => pick("file.ts", "--strategy", "fast"));
  health[0].remaining!.weekly = 30;
  assert.equal(pick("file.ts")?.provider, "gemini");
  assert.equal(pick("file.ts", "--builder", "claude"), undefined);
  health[1].hold = "signed out";
  assert.equal(pick("file.ts"), undefined);
});

test("Grok unlimited stays on hold even with zero spend and a full pool", () => {
  const b = parseBalance(
    "grok",
    JSON.stringify({
      status: "ok",
      period: "weekly",
      plan: "Premium",
      usedPercent: 0,
      resetsAt: new Date(Date.now() + 86400000).toISOString(),
      partialFailure: null,
      payAsYouGo: { mode: "unlimited", usedCents: 0 },
    }),
  );
  assert.match(reason(b)!, /pay-as-you-go/);
});

test("comparable check outcomes influence rank without allowing held providers", () => {
  const a = approve("Fix", ["a.ts"]);
  const m = { model: "sonnet", tier: 1, provider: "claude" as const };
  const h: Health[] = [
    {
      provider: "claude",
      remaining: { weekly: 99, fiveHour: 99 },
      models: [m],
    },
    {
      provider: "gemini",
      remaining: { weekly: 90, fiveHour: 95 },
      models: [{ model: "gemini-test-medium", tier: 1, provider: "gemini" }],
    },
  ];
  const failures = [1, 2, 3].map((i) => ({
    ...m,
    task: "standard",
    ms: 50000,
    tokens: 90000,
    id: String(i),
    ok: false,
  }));
  assert.equal(rank(a, h).selected.provider, "claude");
  assert.equal(rank(a, h, failures).selected.provider, "gemini");
  h[1].hold = "unavailable";
  assert.equal(rank(a, h, failures).selected.provider, "claude");
});

test("local Grok opt-in requires current Premium, zero spending and extra headroom", () => {
  const sample = {
    status: "ok",
    period: "weekly",
    plan: "Premium",
    usedPercent: 10,
    resetsAt: new Date(Date.now() + 86400000).toISOString(),
    partialFailure: null,
    payAsYouGo: { mode: "unlimited", usedCents: 0 },
  };
  const check = (delta: object) =>
    reason(parseBalance("grok", JSON.stringify({ ...sample, ...delta }), true));
  assert.equal(check({}), undefined);
  assert.match(check({ usedPercent: 55 })!, /reserve/);
  for (const payAsYouGo of [
    { mode: "unlimited" },
    { mode: "unlimited", usedCents: 1 },
    { mode: "unknown" },
    null,
  ])
    assert.ok(check({ payAsYouGo }));
  assert.ok(check({ plan: "Free" }));
  assert.throws(() => check({ partialFailure: "missing" }));
});

test("balanced projection spreads comparable work, preserving pins, fit and holds", () => {
  const providers = ["claude", "codex", "gemini", "grok"] as const;
  const health: Health[] = providers.map((provider, i) => ({
    provider,
    remaining: { weekly: 100 - i * 5, fiveHour: 100 },
    models: [{ model: provider, provider, tier: 1 }],
  }));
  const a = approve("Feature", ["a.ts"]);
  const plan = project(Array(10).fill(a), health);
  assert.deepEqual(
    plan.map((d) => d.selected.provider),
    [...providers, ...providers, "claude", "codex"],
  );
  const used = { claude: 7 };
  assert.equal(rank(a, health, [], used).selected.provider, "codex");
  assert.equal(
    rank({ ...a, builder: "claude" }, health, [], used).selected.provider,
    "claude",
  );
  assert.equal(
    rank({ ...a, model: "claude" }, health, [], used).selected.provider,
    "claude",
  );
  assert.equal(
    rank({ ...a, strategy: "quality" }, health, [], used).selected.provider,
    "claude",
  );
  health[1].hold = "blocked";
  health[2].remaining!.weekly = 31;
  health[3].models[0].tier = 0;
  assert.equal(rank(a, health, [], used).selected.provider, "claude");
  health[0].remaining = null;
  health[2].remaining = null;
  assert.equal(rank(a, health).selected, undefined);
});

test("runtime routing exclusions block providers even for manual pins", () => {
  const health: Health[] = [
    {
      provider: "codex",
      remaining: { weekly: 95, fiveHour: 95 },
      models: [{ model: "gpt-test-astra", provider: "codex", tier: 1 }],
    },
    {
      provider: "claude",
      remaining: { weekly: 90, fiveHour: 95 },
      models: [{ model: "sonnet", provider: "claude", tier: 1 }],
    },
    {
      provider: "gemini",
      remaining: { weekly: 85, fiveHour: 95 },
      models: [{ model: "gemini-test-medium", provider: "gemini", tier: 1 }],
    },
  ];
  const filesOnly = rank(
    approve("Feature. Do not run commands.\nBase abc", ["a.ts"]),
    health,
  );
  assert.ok(filesOnly.selected);
  assert.ok(filesOnly.choices.every((c) => c.provider !== "codex"));
  assert.match(filesOnly.excluded.join(" "), /Brief prohibits commands/);
  assert.ok(
    rank(approve("Do not run tests.", ["a.ts"]), health).choices.some(
      (c) => c.provider === "codex",
    ),
  );
  const restrictions = { exclude: { codex: "Excluded for this batch" } };
  const autoDecision = rank(
    approve("Feature", ["a.ts"]),
    health,
    [],
    {},
    restrictions,
  );
  assert.equal(autoDecision.selected?.provider, "claude");
  assert.ok(autoDecision.excluded.includes("codex: Excluded for this batch"));
  const pinnedBuilder = rank(
    approve("Feature", ["a.ts", "--builder", "codex"]),
    health,
    [],
    {},
    restrictions,
  );
  assert.equal(pinnedBuilder.selected, undefined);
  assert.ok(pinnedBuilder.excluded.includes("codex: Excluded for this batch"));
  const pinnedModel = rank(
    approve("Feature", ["a.ts", "--model", "gpt-test-astra"]),
    health.slice(1),
    [],
    {},
    restrictions,
  );
  assert.equal(pinnedModel.selected, undefined);
  assert.ok(pinnedModel.excluded.includes("codex: Excluded for this batch"));
});

test("resilient schedule handles exclusions, per-provider rollover, isolated verification failures, unsafe stops and briefing", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resilient-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  mockBalance(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
  );
  const base = git("rev-parse", "HEAD");
  const codexLog = join(dir, "codex-touched");
  const integrateLog = join(dir, "integrate-calls.log");
  writeFileSync(
    join(dir, "integrate.mts"),
    `import { appendFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
export function integrate(folder: string): string {
  const id = basename(folder);
  if (id === "mlr" && !existsSync(join(folder, "../mlr-unk/calls.jsonl")))
    throw Error("Delivery started before the last builder ran");
  appendFileSync(${JSON.stringify(integrateLog)}, id + "\\n");
  return "integrated " + id;
}
`,
  );
  const mock = (name: string, body: string) =>
    writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n", {
      mode: 0o755,
    });
  mock("plutil", "cat");
  mock("launchctl", "exit 0");
  mock("grok", "exit 1");
  mock("codex", `echo touched >> "${codexLog}"\nexit 1`);
  mock(
    "claude",
    `if [ "$1" = auth ]; then echo '{"authMethod":"claude.ai"}'; exit; fi
if [ "$1" = --help ]; then echo "--model --effort --output-format --tools --strict-mcp-config --setting-sources --no-session-persistence --permission-mode"; exit; fi
if [ -f ../sensitive ]; then mkdir -p server && echo change > server/game.ts; else echo change > result; fi
if [ -f ../provider-error ]; then echo '{"is_error":true,"usage":{"input_tokens":4000}}'; exit; fi
if [ -f ../unknown ]; then echo '{"result":"ok"}'; exit; fi
tokens=$(cat ../tokens 2>/dev/null || echo 30000)
echo "{\\"result\\":\\"ok\\",\\"usage\\":{\\"input_tokens\\":$tokens,\\"output_tokens\\":0}}"`,
  );
  mock(
    "agy",
    `if [ "$1" = models ]; then echo "gemini-test-medium"; echo "gemini-test-high"; exit; fi
if [ "$1" = login ]; then echo "Signed in as test@example.invalid"; exit; fi
if [ "$1" = --help ]; then echo "--model --settings --mode --sandbox --disable-slash-commands --output-format --print-timeout"; exit; fi
if [ -f ../sensitive ]; then mkdir -p server && echo change > server/game.ts; else echo change > result; fi
if [ -f ../provider-error ]; then echo '{"is_error":true,"usage":{"input_tokens":4000}}'; exit; fi
if [ -f ../unknown ]; then echo '{"result":"ok"}'; exit; fi
tokens=$(cat ../tokens 2>/dev/null || echo 30000)
echo "{\\"result\\":\\"ok\\",\\"usage\\":{\\"promptTokenCount\\":$tokens,\\"candidatesTokenCount\\":0}}"`,
  );
  mock(
    "npm",
    `if [ "$1" = ci ] && [ -f ../fail-ci ]; then echo broken-ci; exit 1; fi
if [ "$1" = test ] && [ -f ../fail-test ]; then echo failed-test; exit 1; fi
if [ "$1" = run ] && [ "$2" = type-check ] && [ -f ../fail-tc ]; then echo failed-tc; exit 1; fi
if [ "$1" = run ] && [ "$2" = build:web ] && [ -f ../fail-build ]; then echo failed-build; exit 1; fi`,
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: dir,
        FACTORY_GEMINI_MODEL: "gemini-test-medium",
        PATH: dir + ":" + process.env.PATH,
      },
    });
  const run = (...args: string[]): string => {
    const res = cli(...args);
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const job = (id: string, f: string) => join(dir, "runs", id, f);
  const readJob = (id: string) =>
    JSON.parse(readFileSync(job(id, "job.json"), "utf8"));
  const clock = join(dir, "clock.mjs");
  writeFileSync(
    clock,
    "const real=Date.now();Date.now=()=>real+Number(process.env.HOURS)*3600000;",
  );
  const fire = (id: string, hours: number, customStamp?: string) => {
    const stamp =
      customStamp ??
      digest(JSON.parse(readFileSync(job(id, "batch.json"), "utf8")));
    return spawnSync(
      process.execPath,
      ["--import", clock, "factory.mts", "fire", id, stamp],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: dir,
          FACTORY_GEMINI_MODEL: "gemini-test-medium",
          PATH: dir + ":" + process.env.PATH,
          HOURS: String(hours),
        },
      },
    );
  };
  const now = new Date(Date.now() + 3600000);
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);

  // Batch 1: exclusions, isolated verification failure with counted usage, per-provider rollover, review-required, no eligible provider.
  const ids = ["res1", "res1-b", "res1-c", "res1-d", "res1-e", "res1-f"];
  for (const name of ids) run("new", name, repo, base, "Resilient task");
  run("approve", "res1", "result");
  run("approve", "res1-b", "result");
  run("approve", "res1-c", "server/game.ts");
  run("approve", "res1-d", "result", "--builder", "codex");
  run("approve", "res1-e", "result", "--model", "gpt-test-astra");
  run("approve", "res1-f", "result");
  writeFileSync(job("res1", "fail-test"), "");
  writeFileSync(job("res1", "tokens"), "30000");
  writeFileSync(job("res1-b", "tokens"), "65000");
  writeFileSync(job("res1-c", "sensitive"), "");
  writeFileSync(job("res1-c", "tokens"), "35000");

  // Validate schedule flags.
  assert.match(
    cli(
      "schedule",
      "res1",
      time,
      "--resilient",
      "--exclude=bogus",
      "--run-included",
    ).stderr,
    /Invalid excluded provider/,
  );
  assert.match(
    cli("schedule", "res1", time, "--resilient", "--exclude=", "--run-included")
      .stderr,
    /Invalid excluded provider/,
  );
  assert.match(
    cli("schedule", "res1", time, "--unknown-flag", "--run-included").stderr,
    /Unknown schedule flag/,
  );

  run(
    "schedule",
    "res1",
    time,
    ...ids.slice(1),
    "--resilient",
    "--exclude=codex",
    "--tokens=60000",
    "--run-included",
  );
  const manifest = JSON.parse(readFileSync(job("res1", "batch.json"), "utf8"));
  assert.equal(manifest.resilient, true);
  assert.deepEqual(manifest.exclude, ["codex"]);
  assert.equal(manifest.tokenLimit, 60000);
  // Tampered stamp is rejected without starting jobs.
  assert.match(fire("res1", 2, "badstamp").stderr, /Schedule changed/);

  const res1Fire = fire("res1", 2);
  assert.equal(res1Fire.status, 0, res1Fire.stderr);
  assert.equal(existsSync(codexLog), false);
  assert.equal(readJob("res1").status, "blocked");
  assert.equal(readJob("res1-b").status, "ready-for-inspection");
  assert.equal(readJob("res1-c").status, "review-required");
  assert.equal(readJob("res1-d").status, "skipped");
  assert.equal(readJob("res1-e").status, "skipped");
  assert.equal(readJob("res1-f").status, "skipped");
  // Approved jobs were not modified by runtime restrictions.
  assert.equal(readJob("res1-d").approval.builder, "codex");
  assert.equal(readJob("res1-e").approval.model, "gpt-test-astra");
  assert.equal(readJob("res1").approval.builder, "auto");
  // Verify rollover routing decisions.
  assert.equal(
    JSON.parse(readFileSync(job("res1", "routing.json"), "utf8")).selected
      .provider,
    "claude",
  );
  assert.equal(
    JSON.parse(readFileSync(job("res1-b", "routing.json"), "utf8")).selected
      .provider,
    "gemini",
  );
  assert.equal(
    JSON.parse(readFileSync(job("res1-c", "routing.json"), "utf8")).selected
      .provider,
    "claude",
  );
  const morning1 = readFileSync(job("res1", "morning.md"), "utf8");
  assert.match(morning1, /Mode resilient/);
  assert.match(morning1, /Known tokens 130000/);
  assert.match(morning1, /claude: 65000 tokens \(threshold reached\)/);
  assert.match(morning1, /gemini: 65000 tokens \(threshold reached\)/);
  assert.match(morning1, /codex: 0 tokens \(excluded\)/);
  assert.match(morning1, /## Holds/);
  assert.match(morning1, /codex: Excluded for this batch/);
  assert.match(morning1, /## Review needs/);
  assert.match(morning1, /res1: blocked/);
  assert.match(morning1, /res1-c: review-required/);
  assert.match(morning1, /res1-d: skipped/);
  // Re-firing consumed batch is rejected (no duplicate execution).
  assert.match(fire("res1", 2).stderr, /Schedule already consumed/);

  // Briefing includes blocked and skipped sibling batch context.
  const briefData = JSON.parse(briefing(join(dir, "runs")));
  assert.equal(briefData.batches.length, 1);
  assert.equal(briefData.batches[0].id, "res1");
  assert.equal(briefData.batches[0].resilient, true);
  assert.deepEqual(
    briefData.batches[0].blocked.map((x: { id: string }) => x.id),
    ["res1"],
  );
  assert.deepEqual(
    briefData.batches[0].skipped.map((x: { id: string }) => x.id),
    ["res1-d", "res1-e", "res1-f"],
  );

  // Batch 2: continued execution across type-check and build verification failures.
  for (const name of ["cont", "cont-b", "cont-c"]) {
    run("new", name, repo, base, "Verification test");
    run("approve", name, "result");
    writeFileSync(job(name, "tokens"), "10000");
  }
  writeFileSync(job("cont", "fail-tc"), "");
  writeFileSync(job("cont-b", "fail-build"), "");
  run(
    "schedule",
    "cont",
    time,
    "cont-b",
    "cont-c",
    "--resilient",
    "--exclude=codex",
    "--tokens=125000",
    "--run-included",
  );
  const contFire = fire("cont", 2);
  assert.equal(contFire.status, 0, contFire.stderr);
  assert.equal(readJob("cont").status, "blocked");
  assert.equal(readJob("cont-b").status, "blocked");
  assert.equal(readJob("cont-c").status, "ready-for-inspection");
  assert.match(
    readFileSync(job("cont", "morning.md"), "utf8"),
    /Known tokens 30000/,
  );

  // Batch 3: unknown usage triggers unsafe stop and keeps unstarted jobs queued without duplicate execution.
  for (const name of ["stopu", "stopu-b", "stopu-c"]) {
    run("new", name, repo, base, "Unknown usage stop");
    run("approve", name, "result");
  }
  writeFileSync(job("stopu", "tokens"), "20000");
  writeFileSync(job("stopu-b", "unknown"), "");
  run(
    "schedule",
    "stopu",
    time,
    "stopu-b",
    "stopu-c",
    "--resilient",
    "--exclude=codex",
    "--tokens=125000",
    "--run-included",
  );
  const stopuFire = fire("stopu", 2);
  assert.notEqual(stopuFire.status, 0);
  assert.equal(readJob("stopu").status, "ready-for-inspection");
  assert.equal(readJob("stopu-c").status, "queued");
  assert.ok(readJob("stopu-c").approval);
  assert.equal(readJob("stopu-c").batch, undefined);
  assert.equal(existsSync(job("stopu-c", "calls.jsonl")), false);
  const stopuMorning = readFileSync(job("stopu", "morning.md"), "utf8");
  assert.match(stopuMorning, /Known tokens 20000/);
  assert.match(stopuMorning, /Usage unavailable/);
  assert.match(stopuMorning, /stopu-c queued \(unstarted\)/);
  assert.match(fire("stopu", 2).stderr, /Schedule already consumed/);
  assert.match(run("next"), /stopu-c/);
  run("unqueue", "stopu-c");

  // Batch 4: non-isolated failure (npm ci) stops resilient batch, counts usage, keeps unstarted jobs queued.
  for (const name of ["stopi", "stopi-b"]) {
    run("new", name, repo, base, "Unsafe install stop");
    run("approve", name, "result");
  }
  writeFileSync(job("stopi", "tokens"), "15000");
  writeFileSync(job("stopi", "fail-ci"), "");
  run(
    "schedule",
    "stopi",
    time,
    "stopi-b",
    "--resilient",
    "--exclude=codex",
    "--tokens=125000",
    "--run-included",
  );
  const stopiFire = fire("stopi", 2);
  assert.notEqual(stopiFire.status, 0);
  assert.equal(readJob("stopi").status, "blocked");
  assert.equal(readJob("stopi-b").status, "queued");
  assert.ok(readJob("stopi-b").approval);
  assert.equal(existsSync(job("stopi-b", "calls.jsonl")), false);
  const stopiMorning = readFileSync(job("stopi", "morning.md"), "utf8");
  assert.match(stopiMorning, /Known tokens 15000/);
  assert.match(stopiMorning, /Stopped at npm ci/);
  assert.match(stopiMorning, /stopi-b queued \(unstarted\)/);
  assert.equal(existsSync(codexLog), false);
  assert.equal(existsSync(integrateLog), false);

  // Batch 5: --merge-low-risk invokes integrate(folder) only for checked, known-usage ready-for-inspection jobs.
  for (const name of ["mlr", "mlr-fail", "mlr-rev", "mlr-unk"])
    run("new", name, repo, base, "Merge low risk test");
  run("approve", "mlr", "result");
  run("approve", "mlr-fail", "result");
  run("approve", "mlr-rev", "server/game.ts");
  run("approve", "mlr-unk", "result");
  writeFileSync(job("mlr", "tokens"), "10000");
  writeFileSync(job("mlr-fail", "tokens"), "10000");
  writeFileSync(job("mlr-fail", "fail-test"), "");
  writeFileSync(job("mlr-rev", "tokens"), "10000");
  writeFileSync(job("mlr-rev", "sensitive"), "");
  writeFileSync(job("mlr-unk", "unknown"), "");
  run(
    "schedule",
    "mlr",
    time,
    "mlr-fail",
    "mlr-rev",
    "mlr-unk",
    "--resilient",
    "--exclude=codex",
    "--tokens=125000",
    "--merge-low-risk",
    "--run-included",
  );
  assert.equal(
    JSON.parse(readFileSync(job("mlr", "batch.json"), "utf8")).mergeLowRisk,
    true,
  );
  const mlrFire = fire("mlr", 2);
  assert.notEqual(mlrFire.status, 0);
  assert.deepEqual(readFileSync(integrateLog, "utf8").trim().split("\n"), [
    "mlr",
  ]);
  assert.equal(
    readFileSync(job("mlr", "integration-result.txt"), "utf8"),
    "integrated mlr\n",
  );
  for (const name of ["mlr-fail", "mlr-rev", "mlr-unk"])
    assert.equal(existsSync(job(name, "integration-result.txt")), false);
  const mlrMorning = readFileSync(job("mlr", "morning.md"), "utf8");
  assert.match(mlrMorning, /merge-low-risk/);
  assert.match(mlrMorning, /integrated mlr/);
  const mlrBrief = JSON.parse(briefing(join(dir, "runs")));
  const briefJob = (id: string) =>
    mlrBrief.jobs.find((j: { id: string }) => j.id === id);
  assert.equal(briefJob("mlr").integration, "integrated mlr");
  for (const name of ["mlr-fail", "mlr-rev", "mlr-unk"])
    assert.equal(briefJob(name)?.integration, undefined);

  const live = ["live", "live-error", "live-held", "live-next"];
  for (const id of live) {
    run("new", id, repo, base, "Quota test");
    run(
      "approve",
      id,
      "result",
      "--builder",
      id === "live-next" ? "gemini" : "claude",
    );
  }
  writeFileSync(job("live", "tokens"), "265528");
  writeFileSync(job("live-error", "provider-error"), "");
  run(
    "schedule",
    ...["live", time, ...live.slice(1)],
    "--resilient",
    "--exclude=codex",
    "--run-included",
  );
  const fired = fire("live", 2);
  assert.equal(fired.status, 0, fired.stderr);
  assert.equal(readJob("live").status, "ready-for-inspection");
  assert.equal(readJob("live-error").status, "blocked");
  assert.equal(readJob("live-held").status, "skipped");
  assert.equal(readJob("live-next").status, "ready-for-inspection");
  assert.match(
    readFileSync(job("live", "morning.md"), "utf8"),
    /Provider call failed/,
  );
});

test("quota guard compares percentage points and respects reserves", () => {
  const start = { weekly: 85, fiveHour: 90 };
  assert.equal(spendHold(start, { weekly: 81, fiveHour: 76 }), undefined);
  assert.match(spendHold(start, { weekly: 80, fiveHour: 90 })!, /Weekly/);
  assert.match(spendHold(start, { weekly: 85, fiveHour: 75 })!, /Five-hour/);
  assert.match(spendHold(start, null)!, /unavailable/);
  assert.match(
    spendHold({ weekly: 34, fiveHour: null }, { weekly: 30, fiveHour: null })!,
    /reserve/,
  );
});

test("stops a running builder on a quota drop and preserves partial work", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "work"));
  writeFileSync(join(dir, "brief.md"), "Monitor the fake builder");
  writeFileSync(
    join(dir, "agents.mts"),
    readFileSync(join(import.meta.dirname, "agents.mts"), "utf8").replace(
      "}, 60000);",
      "}, 100);",
    ),
  );
  copyFileSync(
    join(import.meta.dirname, "progress.mts"),
    join(dir, "progress.mts"),
  );
  const quota = readFileSync(join(import.meta.dirname, "quota.mts"), "utf8");
  writeFileSync(
    join(dir, "quota.mts"),
    quota.slice(0, quota.indexOf("async function codex(")) +
      "let n=0; export async function balance(){return {weekly:n++?75:80,fiveHour:null};}",
  );
  writeFileSync(
    join(dir, "grok"),
    `#!/bin/sh
if [ "$1" = whoami ]; then echo '{"isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true}'; exit; fi
echo partial > result
exec /bin/sleep 10
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import {agent} from "./agents.mts"; await agent(".","grok",true,"",true,undefined,["result"]);',
    ],
    {
      cwd: dir,
      env: { ...process.env, PATH: dir },
      encoding: "utf8",
      timeout: 4000,
    },
  );
  assert.match(result.stderr, /Stopped during call: Weekly balance/);
  assert.equal(readFileSync(join(dir, "work/result"), "utf8"), "partial\n");
  assert.match(
    readFileSync(join(dir, "usage.log"), "utf8"),
    /exit interrupted/,
  );
});

import { designSnapshot, issueFingerprint } from "./backlog.mts";
test("next enforces verifyReviewed live issue revision and excludes designReviewer for refined jobs", (t) => {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "refined-next-")));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const factoryDir = join(rootDir, "factory");
  const source = join(rootDir, "dark-war");
  const binDir = join(rootDir, "bin");
  mkdirSync(factoryDir, { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const f of FACTORY_FILES)
    copyFileSync(join(import.meta.dirname, f), join(factoryDir, f));
  mockBalance(factoryDir);

  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(realGit, args, { cwd, encoding: "utf8" }).trim();
  git(source, "init", "-q", "-b", "main");
  mkdirSync(join(source, "src/engine"), { recursive: true });
  writeFileSync(
    join(source, "src/engine/occlusion.ts"),
    "export const x = 1;\n",
  );
  writeFileSync(
    join(source, "src/engine/occlusion.test.ts"),
    "export const t = 1;\n",
  );
  git(source, "add", ".");
  git(
    source,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const base = git(source, "rev-parse", "HEAD");
  git(
    source,
    "remote",
    "add",
    "origin",
    "https://github.com/kylirh/dark-war.git",
  );
  git(source, "update-ref", "refs/remotes/origin/main", base);

  const mockBin = (name: string, body: string) =>
    writeFileSync(join(binDir, name), "#!/bin/sh\nset -eu\n" + body + "\n", {
      mode: 0o755,
    });
  // Intercept only ls-remote so offline test verifies trusted main without network.
  mockBin(
    "git",
    `if [ "$1" = "--no-optional-locks" ] && [ "$2" = "ls-remote" ]; then
  printf '%s\\trefs/heads/main\\n' "${base}"
  exit 0
fi
exec "${realGit}" "$@"`,
  );
  const liveIssueFile = join(rootDir, "live-issue.json");
  mockBin(
    "gh",
    `test ! -f "${join(rootDir, "gh-fail")}"
cat "${liveIssueFile}"`,
  );
  mockBin("npm", "exit 0");
  mockBin("codex", "exit 1");
  mockBin("agy", "exit 1");
  mockBin(
    "grok",
    `if [ "$1" = models ]; then echo "  * grok-4.7"; exit 0; fi
if [ "$1" = --help ]; then echo "--model --output-format --no-subagents --no-memory --disable-web-search --sandbox --permission-mode --tools --max-turns"; exit 0; fi
if [ "$1" = whoami ]; then echo '{"isAuthenticated":true,"hasAccessToken":true,"hasRefreshToken":true}'; exit 0; fi
echo "grok-should-not-build" > "${join(rootDir, "grok-built")}"
exit 1`,
  );
  mockBin(
    "claude",
    `if [ "$1" = auth ]; then echo '{"authMethod":"claude.ai"}'; exit 0; fi
if [ "$1" = --help ]; then echo "--model --effort --output-format --tools --strict-mcp-config --setting-sources --no-session-persistence --permission-mode"; exit 0; fi
echo "export const x = 2;" > src/engine/occlusion.ts
echo "export const t = 2;" > src/engine/occlusion.test.ts
echo '{"result":"ok","usage":{"input_tokens":10,"output_tokens":5}}'`,
  );

  const liveIssue = {
    number: 46,
    url: "https://github.com/kylirh/dark-war/issues/46",
    title: "Fix occlusion edge case",
    body: "Verify with npm test.",
    labels: [{ name: "bug" }],
    state: "OPEN",
    author: { login: "kylirh" },
  };
  const fp = issueFingerprint(liveIssue);
  const proposalHash = "d".repeat(64);
  const id = "refine-46-test";
  const jobDir = join(factoryDir, "runs", id);
  const workDir = join(jobDir, "work");
  mkdirSync(jobDir, { recursive: true });
  execFileSync(realGit, [
    "clone",
    "--quiet",
    "--no-hardlinks",
    "--no-checkout",
    "--",
    source,
    workDir,
  ]);
  git(workDir, "switch", "--quiet", "-c", "factory/" + id, base);
  git(workDir, "remote", "remove", "origin");
  const brief = "Fix occlusion edge case\nBase " + base + "\n";
  writeFileSync(join(jobDir, "brief.md"), brief);
  const job = {
    source,
    base,
    goal: "Fix occlusion edge case",
    issue: liveIssue.url,
    status: "queued",
    approval: {
      ...approve(brief, [
        "src/engine/occlusion.ts",
        "src/engine/occlusion.test.ts",
      ]),
      designReviewer: "grok" as const,
      designPlanner: "claude" as const,
      issueFingerprint: fp,
      proposalHash,
      refinementDate: "2026-12-31",
    },
    designReview: {
      token: "tok-46",
      planner: "claude" as const,
      reviewer: "grok" as const,
      proposalHash,
      issueFingerprint: fp,
      digest: "",
    },
  };
  job.designReview.digest = designSnapshot(jobDir, job, "grok");
  writeFileSync(join(jobDir, "job.json"), JSON.stringify(job, null, 2));

  const runNext = () =>
    spawnSync(process.execPath, ["factory.mts", "next", "--run-included"], {
      cwd: factoryDir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: factoryDir,
        PATH: binDir + ":" + process.env.PATH,
      },
    });

  // Fails before routing when live issue revision changed.
  writeFileSync(
    liveIssueFile,
    JSON.stringify({ ...liveIssue, body: "Changed body" }),
  );
  const stale = runNext();
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /Stale or changed issue revision/);
  assert.equal(existsSync(join(jobDir, "routing.json")), false);
  assert.equal(existsSync(join(jobDir, "calls.jsonl")), false);

  const resetAfterBlock = () => {
    const blocked = JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8"));
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedDesign, job.designReview.digest);
    assert.equal(existsSync(join(jobDir, "calls.jsonl")), false);
    assert.match(
      readFileSync(join(jobDir, "report.md"), "utf8"),
      /Blocked before provider launch/,
    );
    // Each case starts with its own fresh fixture approval.
    writeFileSync(join(jobDir, "job.json"), JSON.stringify(job, null, 2));
  };
  resetAfterBlock();
  // Fails before routing when gh fails.
  writeFileSync(liveIssueFile, JSON.stringify(liveIssue));
  writeFileSync(join(rootDir, "gh-fail"), "");
  const ghErr = runNext();
  assert.notEqual(ghErr.status, 0);
  assert.equal(existsSync(join(jobDir, "routing.json")), false);
  rmSync(join(rootDir, "gh-fail"));

  resetAfterBlock();
  writeFileSync(join(workDir, "unexpected.txt"), "dirty clone");
  assert.match(runNext().stderr, /clean, isolated job clone/);
  rmSync(join(workDir, "unexpected.txt"));
  resetAfterBlock();
  git(workDir, "remote", "add", "origin", source);
  assert.match(runNext().stderr, /clean, isolated job clone/);
  git(workDir, "remote", "remove", "origin");
  resetAfterBlock();
  git(source, "update-ref", "-d", "refs/remotes/origin/main");
  assert.notEqual(runNext().status, 0);
  git(source, "update-ref", "refs/remotes/origin/main", base);
  resetAfterBlock();
  // A dirty main can supply immutable commits. Neither staged nor local
  // changes may enter the reviewed job or be overwritten by the builder.
  writeFileSync(join(source, "src/engine/occlusion.ts"), "user edit");
  git(source, "add", "src/engine/occlusion.ts");
  writeFileSync(join(source, "untracked"), "local file");
  const prior = git(source, "status", "--porcelain");
  // Succeeds when live issue revision matches; grok is excluded as designReviewer.
  const ok = runNext();
  assert.equal(ok.status, 0, ok.stderr);
  const routing = JSON.parse(
    readFileSync(join(jobDir, "routing.json"), "utf8"),
  );
  assert.equal(routing.selected.provider, "claude");
  assert.ok(
    routing.excluded.some((line: string) =>
      line.includes("grok: Reviewed the design"),
    ),
  );
  assert.equal(git(source, "status", "--porcelain"), prior);
  assert.equal(
    readFileSync(join(source, "src/engine/occlusion.ts"), "utf8"),
    "user edit",
  );
  assert.equal(existsSync(join(workDir, "untracked")), false);
  assert.equal(existsSync(join(rootDir, "grok-built")), false);
});
