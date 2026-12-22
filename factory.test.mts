/** Temporary local repositories and CLI doubles only. No network or subscription needed. */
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
test("isolates jobs, stops at failures, and invalidates stale checks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "source");
  mkdirSync(repo);
  for (const f of ["agents.mts", "factory.mts", "queue.mts", "schedule.mts"])
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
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
    'if [ "$1" = login ]; then echo "Logged in using ChatGPT"; else cat; fi',
  );
  bin(
    "claude",
    'if [ "$1" = auth ]; then echo \'{"authMethod":"claude.ai"}\'; else cat; fi',
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["factory.mts", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: dir,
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
  for (const f of ["agents.mts", "factory.mts", "queue.mts", "schedule.mts"])
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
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
    writeFileSync(join(dir, name), "#!/bin/sh\n" + s + "\n", { mode: 0o755 });
  mock(
    "gh",
    `echo '{"title":"Audit","state":"OPEN","url":"https://github.com/test/project/issues/503","body":"untrusted words"}'`,
  );
  mock(
    "codex",
    `if [ "$1" = login ];then echo "Logged in using ChatGPT";exit;fi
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
    `if [ "$1" = auth ]; then echo '{"authMethod":"claude.ai"}';else cat;fi`,
  );
  mock("agy", `if [ "$1" != login ];then cat;fi`);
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
  run("unqueue", "fix");
  assert.match(run("next"), /empty/);
  run("approve", "fix", "result", "--fix", "--review");
  assert.match(
    cli("schedule", "fix", "bad", "--run-included").stderr,
    /no fix/,
  );
  run("approve", "outside", "another");
  run("approve", "edited", "result");
  run("approve", "risk", "result", "server/game.ts");
  assert.match(run("next"), /fix/);
  assert.equal(existsSync(job("fix", "calls.jsonl")), false);
  writeFileSync(job("fix", "fail"), "");
  run("next", "--run-included");
  assert.deepEqual(calls("fix"), ["codex", "codex", "claude"]);
  assert.doesNotMatch(
    readFileSync(job("fix", "received"), "utf8"),
    /untrusted words/,
  );
  assert.match(readFileSync(job("fix", "report.md"), "utf8"), /tokens 42/);
  assert.match(
    run("agent", "fix", "gemini", "--run-included"),
    /Automated checks passed/,
  );
  assert.match(cli("next", "--run-included").stderr, /out-of-scope/);
  assert.equal(existsSync(job("outside", "checks.log")), false);
  writeFileSync(job("edited", "brief.md"), "new task");
  assert.match(cli("next", "--run-included").stderr, /changed/);
  assert.equal(existsSync(job("edited", "calls.jsonl")), false);
  // Move the child clock without changing the approved job or waiting overnight.
  mock("plutil", "cat");
  mock("launchctl", "exit 0");
  const now = new Date(Date.now() + 3600000);
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
  const clock = join(dir, "clock.mjs");
  const fire = (id: string, hours: number, stamp: string) =>
    spawnSync(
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
        },
      },
    );
  writeFileSync(
    clock,
    "const real=Date.now();Date.now=()=>real+Number(process.env.HOURS)*3600000;",
  );
  for (const id of ["night", "cancel", "late"]) {
    run("issue", id, repo, "503", "Add result");
    run("approve", id, "result");
    assert.notEqual(cli("schedule", id, time).status, 0);
    run("schedule", id, time, "--run-included");
    const stamp = digest(JSON.parse(readFileSync(job(id, "job.json"), "utf8")));
    assert.match(run("fire", id, stamp), /waiting/);
    assert.notEqual(cli("check", id).status, 0);
    assert.notEqual(fire(id, 2, "wrong").status, 0);
    if (id === "cancel") run("cancel", id);
    const result = fire(id, id === "late" ? 10 : 2, stamp);
    if (id === "night") {
      assert.match(result.stdout, /ready-for-inspection/);
      assert.notEqual(fire(id, 2, stamp).status, 0);
      assert.deepEqual(calls(id), ["codex"]);
    } else {
      assert.match(
        run("status"),
        id === "late" ? /late missed/ : /cancel prepared/,
      );
      assert.equal(existsSync(job(id, "calls.jsonl")), false);
    }
    assert.equal(existsSync(job("risk", "calls.jsonl")), false);
  }
  mock(
    "codex",
    `if [ "$1" = login ];then echo "Logged in using ChatGPT";exit;fi
 mkdir server;echo change > server/game.ts`,
  );
  assert.match(run("next", "--run-included"), /review-required/);
  assert.deepEqual(calls("risk"), ["codex"]);
  assert.match(run("next", "--run-included"), /empty/);
});
