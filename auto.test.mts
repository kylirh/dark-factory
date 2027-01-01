/** Offline runner fixtures. No account probes or network. */
import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  realpathSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirm, recover, runAuto, windowId } from "./auto.mts";
import { snapshot } from "./factory.mts";
import { rank } from "./routing.mts";
import { approve, VerificationError } from "./queue.mts";
import { briefing } from "./briefing.mts";

const clock = (h: number, m = 0) => new Date(2026, 11, 30, h, m).getTime();
type Deps = NonNullable<Parameters<typeof runAuto>[2]>;
function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "factory-auto-")));
  t.after(() => rmSync(tmp, { force: true, recursive: true }));
  const root = join(tmp, "factory/runs"),
    id = "refine-1-12345678",
    dir = join(root, id),
    work = join(dir, "work"),
    file = "src/client/systems/ui.ts",
    source = join(tmp, "dark-war");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Factory",
        "-c",
        "user.email=tests@example.org",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  mkdirSync(join(work, "src/client/systems"), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, file), "original\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "switch", "-qc", "factory/" + id);
  const approval = {
    ...approve("safe", [file]),
    designReviewer: "grok" as const,
  };
  const job = { base, approval, status: "queued", goal: "safe", source };
  const save = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(value));
  const read = (name: string) =>
    JSON.parse(readFileSync(join(dir, name), "utf8"));
  save("job.json", job);
  const calls: string[] = [];
  let checks = 0;
  const deps: Deps = {
    now: () => clock(22),
    verify: () => "reviewed",
    route: async (_, a, r) =>
      rank(
        a,
        ["claude", "gemini"].map((p) => {
          const provider = p as "claude" | "gemini";
          return {
            provider,
            remaining: { weekly: 90, fiveHour: 90 },
            models: [{ provider, model: p, tier: 1 }],
          };
        }),
        [],
        {},
        r,
      ),
    agent: async (_, role, _run, _extra, _builder, choice) => {
      choice?.beforeLaunch?.();
      calls.push(role);
      writeFileSync(join(work, file), role + "\n");
      const start = Date.now();
      appendFileSync(
        join(dir, "calls.jsonl"),
        JSON.stringify({ start, role, mode: "build" }) + "\n",
      );
      appendFileSync(
        join(dir, "outcomes.jsonl"),
        JSON.stringify({
          start,
          role,
          model: role,
          exit: 0,
          tokens: 23,
          after: { weekly: 80, fiveHour: 80 },
        }) + "\n",
      );
      return "ok";
    },
    check: async (_d, _q, _s, _r, formatted) => {
      checks++;
      const tree = snapshot(dir);
      formatted?.(tree);
      save("job.json", { ...job, status: "checks-passed", tree });
    },
    integrate: () => "Review hold: push to origin/main failed.",
  };
  return {
    dir,
    work,
    root,
    job,
    deps,
    calls,
    read,
    save,
    git,
    source,
    base,
    file,
    checks: () => checks,
    run: () => runAuto(root, true, deps),
  };
}

test("windows, pause, lock, preview, stale design and scarcity never incur calls", async (t) => {
  for (const h of [1, 4, 22]) {
    assert.ok(windowId(clock(h, 14)));
    assert.equal(windowId(clock(h, 15)), undefined);
  }
  const f = fixture(t);
  assert.match(await runAuto(f.root, false, f.deps), /Eligible/);
  f.deps.now = () => clock(12);
  assert.match(await f.run(), /Outside/);
  f.deps.now = () => clock(1);
  writeFileSync(join(f.root, ".auto-paused"), "");
  assert.match(await f.run(), /Paused/);
  rmSync(join(f.root, ".auto-paused"));
  writeFileSync(join(f.root, ".checking"), "");
  await assert.rejects(f.run(), /EEXIST/);
  rmSync(join(f.root, ".checking"));
  f.deps.route = async (_, a) => rank(a, []);
  assert.match(await f.run(), /refine-1/);
  f.deps.verify = () => {
    throw Error("stale issue");
  };
  assert.match(await f.run(), /stale issue/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.read("job.json").status, "queued");
});
test("one scoped handoff, no duplicate slot, retain the patch when push refused", async (t) => {
  const f = fixture(t),
    check = f.deps.check;
  f.deps.check = async (...args) => {
    await check(...args);
    if (f.checks() === 1) {
      writeFileSync(join(f.dir, "checks.log"), "type error");
      throw new VerificationError("Stopped at npm run type-check. See log");
    }
  };
  assert.match(await f.run(), /push to origin/);
  assert.equal(new Set(f.calls).size, 2);
  assert.equal(f.checks(), 2);
  assert.equal(f.read("job.json").status, "review-required");
  assert.ok(
    existsSync(join(f.dir, f.read("auto.json").patch.digest + ".patch")),
  );
  assert.match(await f.run(), /already used/);
});
test("partial work is checked once, never merged after abnormal exit or unknown spend", async (t) => {
  const f = fixture(t),
    build = f.deps.agent;
  f.deps.agent = async (...args) => {
    await build(...args);
    rmSync(join(f.dir, "outcomes.jsonl"));
    throw Error("interrupted");
  };
  assert.match(await f.run(), /interrupted/);
  assert.equal(f.checks(), 1);
  assert.equal(f.calls.length, 1);
  assert.ok(existsSync(f.work));
});
test("out-of-scope files block verification", async (t) => {
  const f = fixture(t);
  f.deps.agent = async () => {
    writeFileSync(join(f.work, "bad"), "bad");
    return "";
  };
  assert.match(await f.run(), /path or mode/);
  assert.equal(f.checks(), 0);
});
test("dead runner preserves partial checkout and torn call records without replay", async (t) => {
  const f = fixture(t);
  f.save("auto.json", { pid: 2147483647, slot: "old", attempts: ["claude"] });
  writeFileSync(join(f.work, f.file), "partial");
  writeFileSync(
    join(f.dir, "calls.jsonl"),
    '{"start":123,"mode":"build"}\n{"sta',
  );
  recover(f.root);
  assert.equal(f.read("auto.json").done, "held");
  assert.ok(existsSync(f.work));
  assert.match(briefing(f.root), /Interrupted/);
  await f.run();
  assert.deepEqual(f.calls, []);
});
test("post-push recovery requires exact origin, base and tree before recycling", async (t) => {
  const f = fixture(t);
  await f.run();
  const j = f.read("auto.json");
  const remote = join(f.root, "origin");
  f.git(f.work, "clone", "-q", "-b", "main", f.work, f.source);
  f.git(f.source, "clone", "-q", "--bare", f.source, remote);
  f.git(f.source, "remote", "set-url", "origin", remote);
  writeFileSync(join(f.source, f.file), readFileSync(join(f.work, f.file)));
  f.git(f.source, "commit", "-qam", "verified");
  const commit = f.git(f.source, "rev-parse", "HEAD");
  f.save("integration-intent.json", { commit, base: f.base });
  assert.throws(() => confirm(f.dir, j, () => true), /Unconfirmed/);
  assert.ok(existsSync(f.work));
  f.git(f.source, "push", "-q", "origin", "main");
  assert.match(
    confirm(f.dir, j, () => true),
    /confirmed on origin/,
  );
  assert.ok(!existsSync(f.work));
  assert.equal(f.read("auto.json").commit, commit);
});

test("quota hold checks saved work without spending on a repair", async (t) => {
  const f = fixture(t),
    agent = f.deps.agent,
    check = f.deps.check;
  f.deps.agent = async (...args) => {
    await agent(...args);
    const path = join(f.dir, "outcomes.jsonl");
    writeFileSync(
      path,
      JSON.stringify({
        ...f.read("outcomes.jsonl"),
        hold: "Weekly reserve reached",
      }) + "\n",
    );
    return "stopped";
  };
  f.deps.check = async (...args) => {
    await check(...args);
    throw new VerificationError("Stopped at npm test. See log");
  };
  assert.match(await f.run(), /Stopped at npm test/);
  assert.equal(f.checks(), 1);
  assert.equal(f.calls.length, 1);
  assert.ok(existsSync(join(f.dir, "milestones.md")));
});
test("a design change during discovery prevents the call", async (t) => {
  const f = fixture(t);
  f.deps.verify = (_, continuation) => (continuation ? "modified" : "approved");
  assert.match(await f.run(), /Design or checkout changed/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.checks(), 0);
});
test("no further repair after two failed checks", async (t) => {
  const f = fixture(t),
    check = f.deps.check;
  f.deps.check = async (...args) => {
    await check(...args);
    writeFileSync(join(f.dir, "checks.log"), "failed");
    throw new VerificationError("Stopped at npm test. See log");
  };
  assert.match(await f.run(), /Stopped at npm test/);
  assert.equal(f.checks(), 2);
  assert.equal(f.calls.length, 2);
  assert.equal(f.read("auto.json").done, "held");
});
