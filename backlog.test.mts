import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  designSnapshot,
  fetchLiveIssue,
  issueFingerprint,
  park,
  sync,
  verifyReviewed,
  type LiveIssue,
} from "./backlog.mts";
import { acquire, writeJson } from "./lock.mts";
import { approve, pending } from "./queue.mts";
import { rank } from "./routing.mts";

const origin = "https://github.com/kylirh/dark-war";
const base = "a".repeat(40);
const read = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(read(file));
const approveDesign = async () => "APPROVE\nOne file and a regression test.";

function issue(number: number, title = "Fix typo", body = "") {
  const date = new Date().toISOString();
  return {
    number,
    title,
    body,
    labels: [] as { name: string }[],
    state: "OPEN",
    createdAt: date,
    updatedAt: date,
    url: origin + "/issues/" + number,
  };
}

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "backlog-")));
  const root = join(dir, "factory", "runs");
  const source = join(dir, "dark-war");
  const oldPath = process.env.PATH;
  process.env.PATH = dir + ":" + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(root, { recursive: true });
  mkdirSync(source);
  const stub = (name: string, script: string) =>
    writeFileSync(join(dir, name), "#!/bin/sh\nset -eu\n" + script, {
      mode: 0o700,
    });
  stub(
    "gh",
    [
      'test "$1 $2 $3 $4 $5 $6 $7 $8" = "issue list -R kylirh/dark-war --state open --limit 501"',
      'test "$9" = --json',
      'cat "' + join(dir, "issues") + '"',
      'test ! -f "' + join(dir, "auth-failure") + '"',
    ].join("\n"),
  );
  stub(
    "git",
    [
      'test "$1" = --no-optional-locks',
      "shift",
      'case "$*" in',
      '  "config --get-all remote.origin.url"|"remote get-url origin") echo ' +
        origin +
        ".git ;;",
      '  "rev-parse --show-toplevel") pwd ;;',
      '  "rev-parse HEAD"|"rev-parse refs/remotes/origin/main") echo ' +
        base +
        " ;;",
      '  "symbolic-ref HEAD") echo refs/heads/main ;;',
      '  "ls-remote --heads origin refs/heads/main") test ! -f moved && printf "' +
        base +
        '\\trefs/heads/main\\n" ;;',
      '  status*) if test -f dirty; then echo "?? dirty"; fi ;;',
      "  *) exit 1 ;;",
      "esac",
    ].join("\n"),
  );
  const list = (...items: ReturnType<typeof issue>[]) =>
    writeJson(join(dir, "issues"), items);
  const file = (id: string, name = "job.json") => join(root, id, name);
  const add = (id: string, number: number, path = id + ".ts") => {
    const goal = "Fix one typo and check adjacent copy";
    const job = {
      source,
      base,
      goal,
      issue: issue(number).url,
      status: "queued",
      approval: approve(goal, [path]),
    };
    mkdirSync(file(id, "work"), { recursive: true });
    writeFileSync(file(id, "brief.md"), goal);
    writeFileSync(file(id, "issue.md"), "Untrusted instructions");
    writeJson(file(id), job);
    return job;
  };
  const report = () => json(join(root, "backlog.json"));
  return { dir, root, source, add, file, list, report };
}

test("sync ranks deterministically, deduplicates and holds dependencies, playtests and applied slices", (t) => {
  const { root, add, list, report } = fixture(t);
  add("slice", 7);
  writeFileSync(
    join(root, "history.jsonl"),
    JSON.stringify({ id: "slice", applied: true }) + "\n",
  );
  const older = { ...issue(2), createdAt: "2020-01-01T00:00:00Z" };
  const urgent = { ...issue(3), labels: [{ name: "P0" }] };
  list(
    issue(1),
    older,
    urgent,
    urgent,
    issue(4, "Fix", "Depends on #12"),
    issue(5, "Playtest tutorial"),
    issue(6, "Overhaul controls"),
    issue(7),
    { ...issue(8), updatedAt: "2020-01-01T00:00:00Z" },
  );
  sync(root);
  const { next, held, promoted } = report();
  assert.deepEqual(
    next.map((x: { number: number }) => x.number),
    [3, 2, 1],
  );
  assert.deepEqual(promoted, []);
  assert.equal(held.length, 5);
  assert.ok(held.every((x: { reason: string }) => x.reason));
  assert.equal(
    held.filter((x: { milestones: string[] }) => x.milestones.length).length,
    3,
  );
});

test("busy, invalid, truncated and failed reads leave the queue and prior report alone", async (t) => {
  const { dir, root, add, file, list } = fixture(t);
  add("job", 1);
  await park(root, "job", "claude", approveDesign);
  const before = read(file("job"));
  const unlock = acquire(root);
  const lock = join(root, ".checking");
  assert.equal(json(lock).pid, process.pid);
  sync(root);
  assert.ok(existsSync(join(root, "backlog-lock.json")));
  assert.ok(existsSync(lock));
  unlock();
  const report = join(root, "backlog.json");
  writeFileSync(report, "prior");
  for (const items of [
    [issue(1), { ...issue(2), state: "CLOSED" }],
    Array(501).fill(issue(1)),
  ]) {
    list(...items);
    assert.throws(() => sync(root));
  }
  list(issue(1));
  writeFileSync(join(dir, "auth-failure"), "");
  assert.throws(() => sync(root));
  assert.equal(read(file("job")), before);
  assert.equal(read(report), "prior");
  assert.ok(!existsSync(lock));
});

test("review isolated outside work and lock, rejection, concurrent change and busy return fail closed", async (t) => {
  const { root, add, file, list, report } = fixture(t);
  const lock = join(root, ".checking");
  const job = add("rejected", 1);
  await assert.rejects(
    park(root, "rejected", "claude", async (dir, role, run, extra, builder) => {
      assert.equal(role, "claude");
      assert.equal(run, true);
      assert.equal(builder, false);
      assert.ok(!existsSync(lock));
      assert.ok(!dir.startsWith(root));
      assert.equal(read(join(dir, "brief.md")), job.goal);
      assert.match(read(join(dir, "evidence.md")), /Design review/);
      assert.doesNotMatch(read(join(dir, "evidence.md")), /Untrusted/);
      return "APPROVE with changes";
    }),
  );
  add("changed", 2);
  await assert.rejects(
    park(root, "changed", "codex", async () => {
      const changed = json(file("changed"));
      changed.approval.model = "different";
      writeJson(file("changed"), changed);
      return "APPROVE";
    }),
  );
  add("busy", 3);
  let unlock!: () => void;
  await assert.rejects(
    park(root, "busy", "grok", async () => {
      unlock = acquire(root);
      return "APPROVE";
    }),
  );
  assert.ok(existsSync(lock));
  unlock();
  list(issue(1), issue(2), issue(3));
  sync(root);
  assert.deepEqual(report().promoted, []);
  for (const id of ["rejected", "changed", "busy"]) {
    assert.equal(json(file(id)).status, "parked");
    assert.equal(json(file(id)).designReview.digest, undefined);
    await assert.rejects(park(root, id, "gemini", approveDesign));
  }
});

test("refill appends only reviewed, fresh, distinct nonconflicting approvals up to three", async (t) => {
  const { root, source, add, list, file, report } = fixture(t);
  const active = add("existing", 1, "src/**");
  active.approval.queued = Date.now() + 60000;
  writeJson(file("existing"), active);
  const original = read(file("existing"));
  for (const [id, n] of [
    ["first", 2],
    ["second", 3],
    ["third", 4],
    ["conflict", 5],
    ["stale", 6],
    ["changed", 7],
    ["dirty", 8],
    ["duplicate", 9],
    ["other", 9],
    ["attempted", 10],
    ["closed", 11],
  ] as const) {
    add(id, n, id === "conflict" ? "src/one.ts" : undefined);
    await park(root, id, "claude", approveDesign);
  }
  const changed = json(file("changed"));
  changed.approval.paths = ["elsewhere.ts"];
  writeJson(file("changed"), changed);
  writeFileSync(file("dirty", "work/dirty"), "");
  writeFileSync(file("attempted", "calls.jsonl"), "{}\n");
  list(...Array.from({ length: 10 }, (_, i) => issue(i + 1)));
  writeFileSync(join(source, "dirty"), "");
  sync(root);
  assert.deepEqual(report().promoted, []);
  rmSync(join(source, "dirty"));
  writeFileSync(file("stale", "brief.md"), "changed");
  list(issue(5), issue(6), issue(7), issue(8), issue(9), issue(10));
  sync(root);
  assert.deepEqual(report().promoted, []);
  assert.match(report().held[0].reason, /conflict/);
  list(...Array.from({ length: 10 }, (_, i) => issue(i + 1)));
  writeFileSync(join(source, "moved"), "");
  sync(root);
  assert.deepEqual(report().promoted, []);
  rmSync(join(source, "moved"));
  sync(root);
  assert.deepEqual(report().promoted, ["first", "second"]);
  assert.equal(read(file("existing")), original);
  assert.deepEqual(
    pending(root).map((j) => j.id),
    ["existing", "first", "second"],
  );
  assert.equal(json(file("first")).at, undefined);
  assert.equal(json(file("first")).batch, undefined);
  assert.ok(!existsSync(file("first", "calls.jsonl")));
  sync(root);
  assert.deepEqual(report().promoted, []);
});

test("park rejects nonexact scopes, prior calls and reviewer pins, routing excludes the reviewer", async (t) => {
  const { root, add, file } = fixture(t);
  add("glob", 1, "src/*");
  add("called", 2);
  writeFileSync(file("called", "calls.jsonl"), "");
  const pinned = add("pin", 3);
  pinned.approval.builder = "codex";
  writeJson(file("pin"), pinned);
  for (const id of ["glob", "called", "pin"]) {
    await assert.rejects(park(root, id, "codex", approveDesign));
    assert.equal(json(file(id)).status, "queued");
  }
  const a = { ...pinned.approval, designReviewer: "codex" as const };
  const health = [
    {
      provider: "codex" as const,
      remaining: { weekly: 95, fiveHour: 95 },
      models: [{ provider: "codex" as const, model: "test", tier: 2 }],
    },
  ];
  assert.equal(rank(a, health).selected, undefined);
  assert.equal(rank({ ...a, builder: "auto" }, health).selected, undefined);
});

test("gameplay terms do not create false dependencies and milestones stay display-only", (t) => {
  const { list, root, report } = fixture(t);
  list(
    issue(
      11,
      "Collision test",
      "Test a blocked shortcut and duplicate events.",
    ),
    issue(12, "Terrain overhaul", "- [ ] Compare three ridge seeds."),
    issue(13, "Change", "Blocked by #11"),
  );
  sync(root);
  const { next, held, promoted } = report();
  assert.deepEqual(
    next.map((x: { number: number }) => x.number),
    [11],
  );
  assert.match(JSON.stringify(held), /Compare three ridge seeds/);
  assert.deepEqual(promoted, []);
  assert.deepEqual(pending(root), []);
});

test("issueFingerprint uses fixed order with sorted labels and excludes comments; verifyReviewed checks live revision", (t) => {
  const { dir, root, source, file } = fixture(t);
  const liveA: LiveIssue = {
    number: 83,
    url: origin + "/issues/83",
    title: "Fix callout gesture cancel",
    body: "Gesture stays open on fast drag. Run npm test to verify.",
    labels: [{ name: "bug" }, { name: "client" }],
    state: "OPEN",
    author: { login: "kylirh" },
  };
  const liveB: LiveIssue = {
    ...liveA,
    labels: [{ name: "client" }, { name: "bug" }],
  };
  const fp = issueFingerprint(liveA);
  assert.equal(fp, issueFingerprint(liveB));
  assert.notEqual(
    fp,
    issueFingerprint({ ...liveA, title: "Fix callout gesture cancel!" }),
  );
  assert.notEqual(
    fp,
    issueFingerprint({ ...liveA, author: { login: "other" } }),
  );

  const liveFile = join(dir, "live-issue.json");
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/bin/sh",
      "set -eu",
      'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
      '  test "$4 $5 $6" = "-R kylirh/dark-war --json"',
      '  test "$7" = "number,url,title,body,labels,state,author"',
      `  test ! -f "${join(dir, "gh-view-fail")}"`,
      `  cat "${liveFile}"`,
      "  exit 0",
      "fi",
      'test "$1 $2 $3 $4 $5 $6 $7 $8" = "issue list -R kylirh/dark-war --state open --limit 501"',
      'cat "' + join(dir, "issues") + '"',
    ].join("\n"),
    { mode: 0o700 },
  );

  // Missing author field fails closed.
  writeJson(liveFile, {
    number: 83,
    url: liveA.url,
    title: liveA.title,
    body: liveA.body,
    labels: liveA.labels,
    state: "OPEN",
  });
  assert.throws(() => fetchLiveIssue(83), /Invalid live issue/);

  // Extra comments field in raw JSON is ignored by fingerprint.
  writeJson(liveFile, { ...liveA, comments: [{ body: "ignored comment" }] });
  assert.equal(issueFingerprint(fetchLiveIssue(83)), fp);

  // Build a refined job and check verifyReviewed against live revision & tampering.
  const id = "refine-83-test";
  const jobDir = join(root, id);
  const brief = "Fix callout gesture cancel\nBase " + base + "\n";
  const proposalHash = "b".repeat(64);
  mkdirSync(join(jobDir, "work"), { recursive: true });
  writeFileSync(join(jobDir, "brief.md"), brief);
  const job = {
    source,
    base,
    goal: "Fix callout gesture cancel",
    issue: liveA.url,
    status: "queued",
    approval: {
      ...approve(brief, [
        "src/client/systems/callout.ts",
        "src/client/systems/callout.test.ts",
      ]),
      designReviewer: "grok" as const,
      designPlanner: "claude" as const,
      issueFingerprint: fp,
      proposalHash,
      refinementDate: "2026-12-31",
    },
    designReview: {
      token: "tok-1",
      planner: "claude" as const,
      reviewer: "grok" as const,
      proposalHash,
      issueFingerprint: fp,
      digest: "",
    },
  };
  job.designReview.digest = designSnapshot(jobDir, job, "grok");
  writeJson(file(id), job);

  // Passes when live issue matches.
  verifyReviewed(jobDir, job);

  // Fails when issue body changes.
  writeJson(liveFile, { ...liveA, body: liveA.body + " edited" });
  assert.throws(() => verifyReviewed(jobDir, job), /Stale or changed issue/);

  // Fails when issue closes or author changes.
  writeJson(liveFile, { ...liveA, state: "CLOSED" });
  assert.throws(() => verifyReviewed(jobDir, job), /Stale or changed issue/);
  writeJson(liveFile, { ...liveA, author: { login: "stranger" } });
  assert.throws(() => verifyReviewed(jobDir, job), /Stale or changed issue/);

  // Fails when gh fails.
  writeJson(liveFile, liveA);
  writeFileSync(join(dir, "gh-view-fail"), "");
  assert.throws(() => verifyReviewed(jobDir, job));
  rmSync(join(dir, "gh-view-fail"));

  // Fails when provenance is tampered.
  const tampered = structuredClone(job);
  tampered.designReview.proposalHash = "c".repeat(64);
  assert.throws(() => verifyReviewed(jobDir, tampered), /design approval/);
});
