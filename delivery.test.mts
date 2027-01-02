/** Offline coverage of PR delivery and retirement, with a local bare Git server. */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  readdirSync,
  copyFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { checkRun, issueNumber } from "./delivery.mts";
import { approve } from "./queue.mts";
import { briefing } from "./briefing.mts";
import { collectDashboardData } from "./dashboard.mts";

test("CI must match head, repository, branch, event and success", () => {
  const good = {
    head_sha: "abc",
    head_branch: "branch",
    head_repository: { full_name: "kylirh/dark-war" },
    name: "CI",
    event: "pull_request",
    conclusion: "success",
  };
  assert(checkRun(good, "abc", "branch"));
  for (const patch of [
    { head_sha: "different" },
    { head_branch: "other" },
    { head_repository: {} },
    { event: "push" },
    { name: "other" },
    { conclusion: "skipped" },
    { conclusion: "neutral" },
  ])
    assert(!checkRun({ ...good, ...patch }, "abc", "branch"));
  assert.throws(() => issueNumber("https://github.com/other/repo/issues/2"));
  assert.equal(approve("a", ["README.md"]).completeIssue, undefined);
  assert.equal(
    approve("a", ["README.md", "--complete-issue", "525"]).completeIssue,
    525,
  );
  assert.throws(() => approve("a", ["README.md", "--complete-issue", "0"]));
});

test("confirmed delivery retires the job, keeps accounting once and protects extra work", async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "df-delivery-")));
  const orig = process.env.PATH;
  t.after(() => {
    process.env.PATH = orig;
    rmSync(home, { recursive: true, force: true });
  });
  const factory = join(home, "factory"),
    root = join(factory, "runs"),
    source = join(home, "dark-war"),
    remote = join(home, "remote"),
    dir = join(root, "tiny"),
    work = join(dir, "work");
  mkdirSync(dir, { recursive: true });
  mkdirSync(source);
  for (const name of readdirSync(import.meta.dirname))
    if (name.endsWith(".mts") && !name.endsWith(".test.mts"))
      copyFileSync(join(import.meta.dirname, name), join(factory, name));
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(home, "init", "--bare", "-q", remote);
  g(source, "init", "-q", "-b", "main");
  g(source, "config", "user.name", "test");
  g(source, "config", "user.email", "test@example.invalid");
  writeFileSync(join(source, "README.md"), "old");
  g(source, "add", ".");
  g(source, "commit", "-qm", "base");
  const base = g(source, "rev-parse", "HEAD");
  g(source, "remote", "add", "origin", remote);
  g(source, "push", "-qu", "origin", "main");
  g(home, "clone", "-q", source, work);
  g(work, "switch", "-qc", "factory/tiny");
  g(work, "remote", "remove", "origin");
  writeFileSync(join(work, "README.md"), "new");
  g(work, "add", ".");
  g(work, "write-tree");
  g(work, "reset", "-q");
  writeFileSync(join(source, "README.md"), "new");
  g(source, "commit", "-qam", "feature");
  const head = g(source, "rev-parse", "HEAD"),
    tree = g(source, "rev-parse", "HEAD^{tree}");
  g(source, "switch", "-q", "--detach");
  g(source, "branch", "-f", "main", base);
  g(source, "switch", "-q", "main");
  const merge = g(
    source,
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    "verified",
  );
  g(source, "push", "-q", "origin", merge + ":refs/heads/main");
  const mod = join(factory, "delivery.mts");
  writeFileSync(
    mod,
    readFileSync(mod, "utf8")
      .replaceAll('url+".git"', JSON.stringify(remote))
      .replaceAll('url + ".git"', JSON.stringify(remote)),
  );
  const delivery = await import(pathToFileURL(mod).href);
  const { retire } = await import(
    pathToFileURL(join(factory, "retire.mts")).href
  );
  const branch = "factory/tiny-" + head.slice(0, 12),
    repo = { full_name: "kylirh/dark-war" };
  const proof = {
    merged: true,
    merge_commit_sha: merge,
    head: { repo, sha: head, ref: branch },
    base: { repo, ref: "main" },
  };
  const intent = { base, head, tree, branch, issue: 525, close: false, pr: 77 };
  const save = (name: string, obj: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(obj));
  save("delivery.json", intent);
  save("job.json", {
    status: "ready-for-inspection",
    source,
    base,
    tree,
    goal: "tiny",
    issue: "https://github.com/kylirh/dark-war/issues/525",
    approval: { paths: ["README.md"] },
  });
  save("calls.jsonl", { mode: "build", start: 101 });
  writeFileSync(
    join(dir, "usage.log"),
    "grok build 101 10ms tokens 123 exit 0",
  );
  writeFileSync(
    join(home, "gh"),
    '#!/bin/sh\ncase "$4" in */pulls/77) cat "' +
      home +
      '/pr.json";; *) exit 1;; esac\n',
    { mode: 0o755 },
  );
  process.env.PATH = home + ":" + orig;
  const setPR = (data: unknown) =>
    writeFileSync(join(home, "pr.json"), JSON.stringify(data));
  assert.throws(
    () => delivery.publish(dir, source, base, head, tree, 525, true),
    /EEXIST/,
  );
  setPR({ ...proof, merged: false });
  assert.throws(() => retire(dir), /Unconfirmed merge/);
  setPR({ ...proof, head: { ...proof.head, sha: base } });
  assert.throws(() => retire(dir), /identity/);
  setPR(proof);
  writeFileSync(join(dir, "unexpected"), "keep");
  assert.throws(() => retire(dir), /artifact/);
  rmSync(join(dir, "unexpected"));
  g(work, "branch", "keep");
  assert.throws(() => retire(dir), /refs/);
  g(work, "branch", "-d", "keep");
  writeFileSync(join(work, "README.md"), "changed");
  assert.throws(() => retire(dir), /changed/);
  writeFileSync(join(work, "README.md"), "new");
  assert.match(retire(dir), /pull\/77$/);
  assert(!existsSync(dir));
  const report = JSON.parse(briefing(root));
  assert.equal(
    report.jobs[0].report,
    "https://github.com/kylirh/dark-war/pull/77",
  );
  assert.equal(report.through, 101);
  briefing(root, "101");
  assert.equal(briefing(root), "");
  const dash = collectDashboardData({ runsDir: root, trustedRepo: source });
  assert.equal(dash.jobs[0].verifiedSha, merge);
  assert.equal(dash.usage.grok.tokens, 123);
});
