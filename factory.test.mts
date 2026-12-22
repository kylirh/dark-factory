/** Temporary local repositories and CLI doubles only. No network or subscription needed. */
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
  for (const f of ["agents.mts", "factory.mts"])
    copyFileSync(join(import.meta.dirname, f), join(dir, f));
  const git = (...a: string[]) =>
    execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "note"), "pinned\n");
  git("add", "note");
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
    'echo "$*" >> ../calls; if [ -f ../fail ] && [ "$1" = test ]; then exit 2; fi',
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
      env: { ...process.env, PATH: dir + ":" + process.env.PATH },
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
  writeFileSync(join(job, "fail"), "");
  assert.notEqual(cli("check", "job").status, 0);
  assert.doesNotMatch(readFileSync(join(job, "calls"), "utf8"), /build/);
  rmSync(join(job, "fail"));
  assert.equal(cli("check", "job").status, 0);
  assert.match(cli("status").stdout, /checks-passed/);
  writeFileSync(join(job, "work/new.ts"), "new");
  assert.match(cli("status").stdout, /recheck/);
  assert.match(cli("review", "job").stdout, /new.ts/);
  assert.equal(readFileSync(join(repo, "note"), "utf8"), "private\n");
});
