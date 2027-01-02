/** Offline integration tests using temporary Git repositories and a local bare remote. */
import { integrate as directIntegrate } from "./integrate.mts";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const MODULE_FILES = [
  "integrate.mts",
  "queue.mts",
  "routing.mts",
  "agents.mts",
  "progress.mts",
  "quota.mts",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8_000_000,
  }).trim();
}

function snapshot(jobDir: string): string {
  const cwd = join(jobDir, "work");
  const index = join(jobDir, `test-index-${process.pid}-${Date.now()}`);
  try {
    const run = (...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_INDEX_FILE: index },
      }).trim();
    run("read-tree", "HEAD");
    run("add", "-A");
    return run("write-tree");
  } finally {
    if (existsSync(index)) unlinkSync(index);
  }
}

interface Fixture {
  tmp: string;
  source: string;
  remote: string;
  runs: string;
  npmCallsFile: string;
  integrate: (dir: string) => string;
  setNpmScript: (body: string) => void;
  makeJob: (opts: {
    id: string;
    paths: string[];
    edits: (workDir: string) => void;
    status?: string;
    base?: string;
    source?: string;
    report?: string;
  }) => { dir: string; work: string; base: string; tree: string };
}

async function createFixture(t: TestContext): Promise<Fixture> {
  const tmp = mkdtempSync(join(tmpdir(), "integrate-fixture-"));
  const originalPath = process.env.PATH ?? "";
  t.after(() => {
    process.env.PATH = originalPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  const factoryDir = join(tmp, "factory");
  const runs = join(factoryDir, "runs");
  const source = join(tmp, "dark-war");
  const remote = join(tmp, "origin.git");
  const binDir = join(tmp, "bin");
  const npmCallsFile = join(tmp, "npm-calls.log");
  mkdirSync(factoryDir, { recursive: true });
  mkdirSync(runs, { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(remote, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  for (const file of MODULE_FILES) {
    copyFileSync(join(import.meta.dirname, file), join(factoryDir, file));
  }

  // Substitute only the publishing boundary for the offline bare remote.
  writeFileSync(
    join(factoryDir, "delivery.mts"),
    `
  import {execFileSync} from 'node:child_process';
  export const issueNumber=()=>123;
  export function publish(dir,cwd,base,head){
    execFileSync("git",["push","origin","HEAD:main"],{cwd})
    execFileSync("git",["merge","--ff-only",head],{cwd:${JSON.stringify(source)}})
    return {commit:head,url:"https://github.com/kylirh/dark-war/pull/1"}
  }`,
  );
  const setNpmScript = (body: string): void => {
    const npmBin = join(binDir, "npm");
    writeFileSync(npmBin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  setNpmScript(
    `echo "$*" >> "${npmCallsFile}"
if [ "$1" = ci ]; then mkdir -p node_modules && touch node_modules/.ok; fi
if [ "$1" = run ] && [ "$2" = build:web ]; then mkdir -p apps/web/dist && echo ok > apps/web/dist/index.html; fi`,
  );
  process.env.PATH = `${binDir}:${originalPath}`;

  git(remote, "init", "--bare", "--quiet");
  git(remote, "symbolic-ref", "HEAD", "refs/heads/main");

  git(source, "init", "--quiet");
  git(source, "symbolic-ref", "HEAD", "refs/heads/main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.invalid");
  git(
    source,
    "remote",
    "add",
    "origin",
    "https://github.com/kylirh/dark-war.git",
  );
  git(
    source,
    "config",
    `url.${pathToFileURL(remote).href}.insteadOf`,
    "https://github.com/kylirh/dark-war.git",
  );

  const seedFiles: Record<string, string> = {
    ".gitignore": "node_modules/\napps/web/dist/\n",
    "README.md": "# Dark War\n",
    "package.json": '{"name":"dark-war","private":true}\n',
    "package-lock.json": '{"name":"dark-war","lockfileVersion":3}\n',
    "docs/guide.md": "Initial guide\n",
    "tools/asset-compiler.test.mjs": "export const ok = true;\n",
    "src/client/systems/input.ts": "export const input = 1;\n",
    "src/client/systems/ui.ts": "export const ui = 1;\n",
    "src/client/systems/decision-summary.ts": "export const summary = 1;\n",
    "src/client/systems/first-play-hints.ts": "export const hints = 1;\n",
    "src/client/systems/audio.ts": "export const audio = 1;\n",
    "src/engine/utils/critical-health.ts": "export const threshold = 0.2;\n",
    "src/engine/content/contextual-quotes.ts": "export const quotes = [];\n",
    "src/engine/core/game.ts": "export const game = 1;\n",
    "server/index.ts": "export const server = 1;\n",
  };
  for (const [rel, content] of Object.entries(seedFiles)) {
    const target = join(source, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(source, "add", "-A");
  git(source, "commit", "-qm", "initial");
  git(source, "push", "-q", "-u", "origin", "main");

  const loaded = (await import(
    pathToFileURL(join(factoryDir, "integrate.mts")).href
  )) as { integrate: (dir: string) => string };

  const makeJob: Fixture["makeJob"] = ({
    id,
    paths,
    edits,
    status = "ready-for-inspection",
    base = git(source, "rev-parse", "HEAD"),
    source: jobSource = source,
    report = "# ready-for-inspection\n\nFiles " + paths.join(", ") + "\n",
  }) => {
    const dir = join(runs, id);
    const work = join(dir, "work");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--",
      source,
      work,
    ]);
    git(work, "switch", "--quiet", "-c", `factory/${id}`, base);
    git(work, "remote", "remove", "origin");
    edits(work);
    const tree = snapshot(dir);
    writeFileSync(join(dir, "brief.md"), `Goal for ${id}\n`);
    if (report) writeFileSync(join(dir, "report.md"), report);
    writeFileSync(
      join(dir, "job.json"),
      JSON.stringify(
        {
          goal: `Goal for ${id}`,
          base,
          source: jobSource,
          status,
          tree,
          approval: {
            brief: `Goal for ${id}\n`,
            paths,
            queued: Date.now(),
            builder: "codex",
            fix: false,
            review: false,
          },
        },
        null,
        2,
      ),
    );
    return { dir, work, base, tree };
  };

  return {
    tmp,
    source,
    remote,
    runs,
    npmCallsFile,
    integrate: loaded.integrate,
    setNpmScript,
    makeJob,
  };
}

test("reuses checks when main matches base, then reruns checks for a second non-overlapping job", async (t) => {
  const fx = await createFixture(t);
  const initialBase = git(fx.source, "rev-parse", "HEAD");

  const job1 = fx.makeJob({
    id: "ui-hints-1",
    paths: [
      "docs/guide.md",
      "src/client/systems/first-play-hints.ts",
      "src/client/systems/hints.test.ts",
    ],
    edits: (work) => {
      writeFileSync(join(work, "docs/guide.md"), "Updated guide\n");
      writeFileSync(
        join(work, "src/client/systems/first-play-hints.ts"),
        "export const hints = 2;\n",
      );
      writeFileSync(
        join(work, "src/client/systems/hints.test.ts"),
        "export const hintsTest = true;\n",
      );
    },
  });

  const job2 = fx.makeJob({
    id: "quotes-2",
    base: initialBase,
    paths: [
      "tools/asset-compiler.test.mjs",
      "src/engine/utils/critical-health.ts",
      "src/engine/content/contextual-quotes.ts",
    ],
    edits: (work) => {
      writeFileSync(
        join(work, "tools/asset-compiler.test.mjs"),
        "export const ok = 'verified';\n",
      );
      writeFileSync(
        join(work, "src/engine/utils/critical-health.ts"),
        "export const threshold = 0.25;\n",
      );
      writeFileSync(
        join(work, "src/engine/content/contextual-quotes.ts"),
        'export const quotes = ["Stay sharp"];\n',
      );
    },
  });

  const out1 = fx.integrate(job1.dir);
  assert.match(out1, /^Integrated ui-hints-1 \([0-9a-f]{40}, reused checks/);
  assert.equal(existsSync(fx.npmCallsFile), false);
  const commit1 = git(fx.source, "rev-parse", "HEAD");
  assert.ok(out1.includes(commit1));
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), commit1);
  assert.equal(git(fx.source, "rev-parse", `${commit1}^{tree}`), job1.tree);
  assert.equal(
    git(fx.source, "log", "-1", "--format=%s", commit1),
    "feat(factory): integrate ui-hints-1",
  );
  // Checked job clone is preserved untouched at its original base and tree.
  assert.equal(git(job1.work, "rev-parse", "HEAD"), initialBase);
  assert.equal(snapshot(job1.dir), job1.tree);
  const report1 = readFileSync(join(job1.dir, "report.md"), "utf8");
  assert.match(report1, /^# ready-for-inspection/);
  assert.match(report1, /^Files docs\/guide\.md/m);
  assert.ok(report1.includes(commit1));

  // Second job was based on initialBase; main has since advanced to commit1 without overlap.
  const out2 = fx.integrate(job2.dir);
  assert.match(out2, /^Integrated quotes-2 \([0-9a-f]{40}, reran checks/);
  const commit2 = git(fx.source, "rev-parse", "HEAD");
  assert.ok(out2.includes(commit2));
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), commit2);
  assert.equal(git(fx.source, "rev-parse", `${commit2}^`), commit1);
  assert.equal(
    git(fx.source, "log", "-1", "--format=%s", commit2),
    "feat(factory): integrate quotes-2",
  );
  assert.deepEqual(readFileSync(fx.npmCallsFile, "utf8").trim().split("\n"), [
    "ci",
    "run type-check",
    "test",
    "run build:ts",
    "run build:web",
  ]);
  assert.ok(existsSync(join(job2.dir, "integration.log")));
  assert.equal(
    readFileSync(join(fx.source, "docs/guide.md"), "utf8"),
    "Updated guide\n",
  );
  assert.equal(
    readFileSync(
      join(fx.source, "src/engine/content/contextual-quotes.ts"),
      "utf8",
    ),
    'export const quotes = ["Stay sharp"];\n',
  );

  // Temporary worktrees are always cleaned.
  const worktrees = git(fx.source, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  assert.equal(worktrees.length, 1);

  const history = readFileSync(join(fx.runs, "history.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(history.length, 2);
  assert.equal(history[0].id, "ui-hints-1");
  assert.equal(history[0].applied, true);
  assert.equal(history[0].commit, commit1);
  assert.equal(history[1].id, "quotes-2");
  assert.equal(history[1].applied, true);
  assert.equal(history[1].commit, commit2);
});

test("holds on overlapping changes since base and on failed or mutating rerun checks", async (t) => {
  const fx = await createFixture(t);
  const base = git(fx.source, "rev-parse", "HEAD");

  const overlapJob = fx.makeJob({
    id: "overlap-input",
    base,
    paths: ["src/client/systems/input.ts"],
    edits: (work) => {
      writeFileSync(
        join(work, "src/client/systems/input.ts"),
        "export const input = 2;\n",
      );
    },
  });

  const checkFailJob = fx.makeJob({
    id: "failing-ui",
    base,
    paths: ["src/client/systems/ui.ts"],
    edits: (work) => {
      writeFileSync(
        join(work, "src/client/systems/ui.ts"),
        "export const ui = 2;\n",
      );
    },
  });

  const mutatingCheckJob = fx.makeJob({
    id: "mutating-summary",
    base,
    paths: ["src/client/systems/decision-summary.ts"],
    edits: (work) => {
      writeFileSync(
        join(work, "src/client/systems/decision-summary.ts"),
        "export const summary = 2;\n",
      );
    },
  });

  // Advance main and origin/main on src/client/systems/input.ts.
  writeFileSync(
    join(fx.source, "src/client/systems/input.ts"),
    "export const input = 99;\n",
  );
  git(fx.source, "add", "src/client/systems/input.ts");
  git(fx.source, "commit", "-qm", "upstream input change");
  git(fx.source, "push", "-q", "origin", "main");
  const upstreamMain = git(fx.source, "rev-parse", "HEAD");

  const overlapRes = fx.integrate(overlapJob.dir);
  assert.match(
    overlapRes,
    /Review hold: .*overlap.*src\/client\/systems\/input\.ts/,
  );
  assert.equal(existsSync(fx.npmCallsFile), false);
  assert.equal(git(fx.source, "rev-parse", "HEAD"), upstreamMain);
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), upstreamMain);
  assert.match(
    readFileSync(join(overlapJob.dir, "report.md"), "utf8"),
    /Review hold: .*overlap/,
  );

  // Non-overlapping job reruns checks, stops when npm test fails, and never mutates main.
  fx.setNpmScript(
    `echo "$*" >> "${fx.npmCallsFile}"
if [ "$1" = test ]; then echo "unit failure" >&2; exit 1; fi`,
  );
  const failRes = fx.integrate(checkFailJob.dir);
  assert.match(failRes, /Review hold: .*npm test/);
  assert.deepEqual(readFileSync(fx.npmCallsFile, "utf8").trim().split("\n"), [
    "ci",
    "run type-check",
    "test",
  ]);
  assert.match(
    readFileSync(join(checkFailJob.dir, "integration.log"), "utf8"),
    /unit failure/,
  );
  assert.equal(git(fx.source, "rev-parse", "HEAD"), upstreamMain);
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), upstreamMain);

  // Non-overlapping job passes exit codes, but a check step dirties the worktree.
  fx.setNpmScript(`if [ "$1" = test ]; then echo "dirty" >> README.md; fi`);
  const dirtyCheckRes = fx.integrate(mutatingCheckJob.dir);
  assert.match(
    dirtyCheckRes,
    /Review hold: .*changed during integration checks/,
  );
  assert.equal(git(fx.source, "rev-parse", "HEAD"), upstreamMain);
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), upstreamMain);
  assert.equal(existsSync(join(fx.runs, "history.jsonl")), false);

  const worktrees = git(fx.source, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  assert.equal(worktrees.length, 1);
});

test("enforces allowlist, diff limits, mode/type bans, exact approvals, and source state holds", async (t) => {
  // Direct module export never throws on invalid inputs or untrusted sources.
  assert.match(directIntegrate(""), /Review hold:/);
  assert.match(directIntegrate("/nonexistent/factory/job"), /Review hold:/);

  const fx = await createFixture(t);
  const initialMain = git(fx.source, "rev-parse", "HEAD");

  // 1. Wrong status
  const reviewHoldJob = fx.makeJob({
    id: "needs-review",
    status: "review-required",
    paths: ["docs/guide.md"],
    edits: (work) => writeFileSync(join(work, "docs/guide.md"), "edit\n"),
  });
  assert.match(fx.integrate(reviewHoldJob.dir), /Review hold: .*status/);

  // 2. Tree changed since checks (untracked file added after check)
  const staleTreeJob = fx.makeJob({
    id: "stale-tree",
    paths: ["docs/guide.md", "docs/extra.md"],
    edits: (work) => writeFileSync(join(work, "docs/guide.md"), "checked\n"),
  });
  writeFileSync(join(staleTreeJob.work, "docs/extra.md"), "unverified\n");
  assert.match(fx.integrate(staleTreeJob.dir), /Review hold: .*changed since/);

  // 3. Glob in approval paths
  const globJob = fx.makeJob({
    id: "glob-approval",
    paths: ["docs/*.md"],
    edits: (work) => writeFileSync(join(work, "docs/guide.md"), "glob\n"),
  });
  assert.match(fx.integrate(globJob.dir), /Review hold: .*glob/);

  // 4. Changed file outside exact approval
  const unapprovedFileJob = fx.makeJob({
    id: "outside-approval",
    paths: ["docs/guide.md"],
    edits: (work) => {
      writeFileSync(join(work, "docs/guide.md"), "approved\n");
      writeFileSync(join(work, "docs/other.md"), "unapproved\n");
    },
  });
  assert.match(fx.integrate(unapprovedFileJob.dir), /Review hold: .*approval/);

  // 5. Sensitive paths (including sensitive test path under src/**/*.test.ts)
  const sensitiveTestJob = fx.makeJob({
    id: "sens-test",
    paths: ["src/net/protocol.test.ts"],
    edits: (work) => {
      mkdirSync(join(work, "src/net"), { recursive: true });
      writeFileSync(join(work, "src/net/protocol.test.ts"), "export {};\n");
    },
  });
  assert.match(fx.integrate(sensitiveTestJob.dir), /Review hold: .*sensitive/);

  // 6. Package file
  const pkgJob = fx.makeJob({
    id: "pkg-edit",
    paths: ["package.json"],
    edits: (work) =>
      writeFileSync(join(work, "package.json"), '{"name":"changed"}\n'),
  });
  assert.match(fx.integrate(pkgJob.dir), /Review hold: .*package/);

  // 7. Non-allowlisted files (nested docs/**/*.md and non-allowlisted TS file)
  const nestedDocJob = fx.makeJob({
    id: "nested-doc",
    paths: ["docs/sub/nested.md"],
    edits: (work) => {
      mkdirSync(join(work, "docs/sub"), { recursive: true });
      writeFileSync(join(work, "docs/sub/nested.md"), "nested\n");
    },
  });
  assert.match(fx.integrate(nestedDocJob.dir), /Review hold: .*allowlist/);

  const disallowedTsJob = fx.makeJob({
    id: "audio-ts",
    paths: ["src/client/systems/audio.ts"],
    edits: (work) =>
      writeFileSync(
        join(work, "src/client/systems/audio.ts"),
        "export const audio = 2;\n",
      ),
  });
  assert.match(fx.integrate(disallowedTsJob.dir), /Review hold: .*allowlist/);

  // 8. Diff > 400 changed lines
  const largeDiffJob = fx.makeJob({
    id: "large-diff",
    paths: ["docs/large.md"],
    edits: (work) =>
      writeFileSync(
        join(work, "docs/large.md"),
        Array.from({ length: 401 }, (_, i) => `line ${i}`).join("\n") + "\n",
      ),
  });
  assert.match(fx.integrate(largeDiffJob.dir), /Review hold: .*401.*400/);

  // 9. Deletion, rename, mode change, symlink, binary
  const deleteJob = fx.makeJob({
    id: "delete-doc",
    paths: ["docs/guide.md"],
    edits: (work) => unlinkSync(join(work, "docs/guide.md")),
  });
  assert.match(fx.integrate(deleteJob.dir), /Review hold: .*deletion/);

  const renameJob = fx.makeJob({
    id: "rename-doc",
    paths: ["docs/guide.md", "docs/handbook.md"],
    edits: (work) => {
      writeFileSync(
        join(work, "docs/handbook.md"),
        readFileSync(join(work, "docs/guide.md")),
      );
      unlinkSync(join(work, "docs/guide.md"));
    },
  });
  assert.match(fx.integrate(renameJob.dir), /Review hold: .*rename/);

  const modeJob = fx.makeJob({
    id: "mode-change",
    paths: ["docs/guide.md"],
    edits: (work) => {
      writeFileSync(join(work, "docs/guide.md"), "chmod\n");
      chmodSync(join(work, "docs/guide.md"), 0o755);
    },
  });
  assert.match(fx.integrate(modeJob.dir), /Review hold: .*mode/);

  const symlinkJob = fx.makeJob({
    id: "symlink-doc",
    paths: ["docs/link.md"],
    edits: (work) => symlinkSync("guide.md", join(work, "docs/link.md")),
  });
  assert.match(fx.integrate(symlinkJob.dir), /Review hold: .*symlink/);

  const binaryJob = fx.makeJob({
    id: "binary-doc",
    paths: ["docs/bin.md"],
    edits: (work) =>
      writeFileSync(join(work, "docs/bin.md"), Buffer.from([0x68, 0x00, 0x69])),
  });
  assert.match(fx.integrate(binaryJob.dir), /Review hold: .*binary/);

  // 10. Source repo dirty (preserves user work untouched), wrong branch, out-of-sync origin, untrusted origin
  const validJob = fx.makeJob({
    id: "valid-hold-check",
    paths: ["docs/guide.md"],
    edits: (work) => writeFileSync(join(work, "docs/guide.md"), "ready\n"),
  });

  writeFileSync(join(fx.source, "user-draft.txt"), "keep me\n");
  assert.match(
    fx.integrate(validJob.dir),
    /Review hold: .*uncommitted|untracked/,
  );
  assert.equal(
    readFileSync(join(fx.source, "user-draft.txt"), "utf8"),
    "keep me\n",
  );
  unlinkSync(join(fx.source, "user-draft.txt"));

  git(fx.source, "switch", "-q", "-c", "feature");
  assert.match(fx.integrate(validJob.dir), /Review hold: .*main/);
  git(fx.source, "switch", "-q", "main");

  git(fx.source, "commit", "-qm", "local unpushed", "--allow-empty");
  assert.match(fx.integrate(validJob.dir), /Review hold: .*origin\/main/);
  git(fx.source, "reset", "--quiet", "--hard", initialMain);

  // Remote origin/main moved ahead of local main without local fetch
  const peerClone = join(fx.tmp, "peer");
  execFileSync("git", ["clone", "--quiet", fx.remote, peerClone]);
  git(peerClone, "config", "user.name", "Peer");
  git(peerClone, "config", "user.email", "peer@example.invalid");
  git(peerClone, "commit", "-qm", "remote advance", "--allow-empty");
  git(peerClone, "push", "-q", "origin", "main");
  assert.match(fx.integrate(validJob.dir), /Review hold: .*origin\/main/);
  git(fx.source, "fetch", "-q", "origin");
  git(fx.source, "merge", "--quiet", "--ff-only", "origin/main");

  // Non-ancestor base commit
  git(fx.source, "switch", "-q", "-c", "diverged");
  git(fx.source, "commit", "-qm", "side commit", "--allow-empty");
  const divergedSha = git(fx.source, "rev-parse", "HEAD");
  git(fx.source, "switch", "-q", "main");
  const divergedJob = fx.makeJob({
    id: "diverged-base",
    base: divergedSha,
    paths: ["docs/guide.md"],
    edits: (work) => writeFileSync(join(work, "docs/guide.md"), "side\n"),
  });
  assert.match(fx.integrate(divergedJob.dir), /Review hold: .*ancestor/);

  // Untrusted origin URL
  git(
    fx.source,
    "remote",
    "set-url",
    "origin",
    "https://example.invalid/other.git",
  );
  assert.match(fx.integrate(validJob.dir), /Review hold: .*origin/);
  git(
    fx.source,
    "remote",
    "set-url",
    "origin",
    "https://github.com/kylirh/dark-war.git",
  );

  // Gitlink (160000) rejection
  const subRepo = join(fx.tmp, "sub");
  mkdirSync(subRepo);
  git(subRepo, "init", "--quiet");
  git(subRepo, "config", "user.name", "Test");
  git(subRepo, "config", "user.email", "test@example.invalid");
  git(subRepo, "commit", "-qm", "sub1", "--allow-empty");
  const sub1 = git(subRepo, "rev-parse", "HEAD");
  git(subRepo, "commit", "-qm", "sub2", "--allow-empty");
  const sub2 = git(subRepo, "rev-parse", "HEAD");
  mkdirSync(join(fx.source, "docs/mod.md"), { recursive: true });
  git(
    fx.source,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${sub1},docs/mod.md`,
  );
  git(fx.source, "commit", "-qm", "seed gitlink");
  git(fx.source, "push", "-q", "origin", "main");

  const gitlinkJob = fx.makeJob({
    id: "gitlink-job",
    paths: ["docs/mod.md"],
    edits: (work) => {
      const nested = join(work, "docs/mod.md");
      rmSync(nested, { recursive: true, force: true });
      execFileSync("git", ["clone", "--quiet", subRepo, nested]);
      git(nested, "checkout", "--quiet", sub2);
    },
  });
  assert.match(fx.integrate(gitlinkJob.dir), /Review hold: .*gitlink/);
});

test("runs npm ci for reused checks when tracked .githooks/pre-commit is present", async (t) => {
  const fx = await createFixture(t);
  fx.setNpmScript(
    `echo "$*" >> "${fx.npmCallsFile}"
if [ "$1" = ci ]; then
  mkdir -p node_modules/.bin
  printf '#!/bin/sh\\nexit 0\\n' > node_modules/.bin/prettier
  chmod 755 node_modules/.bin/prettier
fi`,
  );

  mkdirSync(join(fx.source, ".githooks"), { recursive: true });
  writeFileSync(
    join(fx.source, ".githooks/pre-commit"),
    "#!/bin/sh\nexec ./node_modules/.bin/prettier --check docs/guide.md\n",
    { mode: 0o755 },
  );
  git(fx.source, "add", ".githooks/pre-commit");
  git(fx.source, "commit", "-qm", "track pre-commit hook");
  git(fx.source, "push", "-q", "origin", "main");
  git(fx.source, "config", "core.hooksPath", ".githooks");

  const job = fx.makeJob({
    id: "hook-reuse",
    paths: ["docs/guide.md"],
    edits: (work) => {
      writeFileSync(join(work, "docs/guide.md"), "Hook-checked guide\n");
    },
  });

  const out = fx.integrate(job.dir);
  assert.match(out, /^Integrated hook-reuse \([0-9a-f]{40}, reused checks/);
  assert.deepEqual(readFileSync(fx.npmCallsFile, "utf8").trim().split("\n"), [
    "ci",
  ]);
  assert.ok(existsSync(join(job.dir, "integration.log")));
  const commit = git(fx.source, "rev-parse", "HEAD");
  assert.equal(git(fx.remote, "rev-parse", "refs/heads/main"), commit);
  assert.equal(git(fx.source, "rev-parse", `${commit}^{tree}`), job.tree);
});
