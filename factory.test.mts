/** Temporary local repositories and CLI doubles only. No network or subscription needed. */
import { parseBalance, reason } from "./quota.mts";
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
  "routing.mts",
  "agents.mts",
  "factory.mts",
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
 *acceptEdits*) grep -q 'Only edit files matching' || exit 5; echo 'updated' > README.md ;;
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
  assert.deepEqual(usage({}), { weekly: 57.5, fiveHour: null });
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
