/** Offline fixtures for dashboard.mts: escaping, missing/malformed data, contradictory outcomes, lock states, and commit validation. */
import {
  collectDashboardData,
  escapeHtml,
  renderDashboardHtml,
  validateIssueUrl,
  writeDashboard,
} from "./dashboard.mts";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "factory-dashboard-"));
}

function initGitRepo(dir: string): {
  mainSha: string;
  sideSha: string;
} {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file: string, content: string, msg: string): string => {
    writeFileSync(join(dir, file), content);
    git("add", file);
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      msg,
    );
    return git("rev-parse", "HEAD");
  };
  const mainSha = commit("a.txt", "main\n", "init");
  git("checkout", "-qb", "side");
  const sideSha = commit("b.txt", "side\n", "side");
  git("checkout", "-q", "main");
  return { mainSha, sideSha };
}

test("escapes untrusted strings, enforces CSP and link validation, and hides secrets/paths/goals", (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const jobDir = join(runs, "xss-job");
  mkdirSync(jobDir, { recursive: true });

  writeFileSync(
    join(jobDir, "job.json"),
    JSON.stringify({
      source: "/Users/alice/private-secret-path/dark-war",
      goal: "SECRET_JOB_GOAL_SHOULD_NOT_APPEAR",
      status: "running",
      issue: "https://github.com/kylirh/dark-war/issues/42",
      base: "a".repeat(40),
      approval: { queued: 1_700_000_000_000, builder: "codex" },
    }),
  );
  writeFileSync(join(jobDir, "brief.md"), "SECRET_PROMPT_CONTENT\n");
  writeFileSync(join(jobDir, "codex-1.log"), "RAW_LOG_OUTPUT_SECRET\n");
  writeFileSync(
    join(jobDir, "routing.json"),
    JSON.stringify({
      selected: { provider: "codex", model: '<img src=x onerror="alert(1)">' },
    }),
  );
  writeFileSync(
    join(jobDir, "progress.json"),
    JSON.stringify({
      startedAt: 1_700_000_000_000,
      sampledAt: 1_700_000_050_000,
      lastProgressAt: 1_700_000_040_000,
      idle: 10_000,
      state: "<script>alert(1)</script>",
      reason: 'Checking "files" & /Users/alice/secret.txt',
      changed: 2,
    }),
  );
  writeFileSync(
    join(runs, ".checking"),
    JSON.stringify({ pid: 4242, at: 1_700_000_000_000 }),
  );
  writeFileSync(
    join(runs, "backlog.json"),
    JSON.stringify({
      updatedAt: 1_700_000_050_000,
      promoted: ["<b>M1</b>"],
      next: [
        {
          number: 7,
          title: '<script>evil()</script> & "quotes"',
          url: "https://github.com/kylirh/dark-war/issues/7",
          reason: "High value <tag>",
          milestones: ["<b>M1</b>"],
        },
        {
          number: 8,
          title: "Bad URL item",
          url: "javascript:alert(1)",
          reason: "Should not link",
          milestones: [],
        },
      ],
      held: [
        {
          number: 9,
          title: "Held item",
          url: "https://evil.example/kylirh/dark-war/issues/9",
          reason: "Waiting",
          milestones: ["M2"],
        },
      ],
    }),
  );

  const outPath = writeDashboard({
    runsDir: runs,
    trustedRepo: join(root, "dark-war"),
    now: 1_700_000_060_000,
    checkPid: () => "live",
  });
  const html = readFileSync(outPath, "utf8");

  assert.equal(statSync(outPath).mode & 0o777, 0o600);
  assert.equal(
    readdirSync(runs).some((f) => f.startsWith(".dashboard.html.")),
    false,
  );
  assert.match(
    html,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/,
  );
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("SECRET_JOB_GOAL_SHOULD_NOT_APPEAR"), false);
  assert.equal(html.includes("SECRET_PROMPT_CONTENT"), false);
  assert.equal(html.includes("RAW_LOG_OUTPUT_SECRET"), false);
  assert.equal(html.includes("/Users/alice/"), false);
  assert.equal(html.includes('<img src=x onerror="alert(1)">'), false);
  assert.equal(
    html.includes(
      "&lt;script&gt;evil()&lt;/script&gt; &amp; &quot;quotes&quot;",
    ),
    true,
  );
  assert.equal(
    html.includes(
      '<a href="https://github.com/kylirh/dark-war/issues/42" rel="noopener">#42</a>',
    ),
    true,
  );
  assert.equal(
    html.includes(
      '<a href="https://github.com/kylirh/dark-war/issues/7" rel="noopener">#7</a>',
    ),
    true,
  );
  assert.equal(html.includes("javascript:alert(1)"), false);
  assert.equal(html.includes("evil.example"), false);

  assert.equal(validateIssueUrl("https://github.com/../repo/issues/1"), null);
  assert.equal(validateIssueUrl("https://github.com/a/b/issues/0"), null);
  assert.equal(validateIssueUrl("http://github.com/a/b/issues/1"), null);
  assert.equal(escapeHtml(`a&b<c>d"e'f`), "a&amp;b&lt;c&gt;d&quot;e&#39;f");
});

test("verifies 40-hex commits via git merge-base in trusted repo only and distinguishes merged vs applied vs contradictory", (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trustedRepo = join(root, "dark-war");
  const untrustedRepo = join(root, "evil-repo");
  const runs = join(root, "runs");
  const trusted = initGitRepo(trustedRepo);
  const untrusted = initGitRepo(untrustedRepo);

  const mkJob = (
    id: string,
    status: string,
    source: string,
    integration?: string,
  ): void => {
    const dir = join(runs, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "job.json"),
      JSON.stringify({ status, source, base: trusted.mainSha }),
    );
    writeFileSync(
      join(dir, "usage.log"),
      `codex build 1700000001000 1000ms tokens 1,200 exit 0\n`,
    );
    if (integration !== undefined) {
      writeFileSync(join(dir, "integration-result.txt"), integration + "\n");
    }
  };

  mkJob(
    "merged-ok",
    "ready-for-inspection",
    trustedRepo,
    `Integrated merged-ok (${trusted.mainSha}, reran checks, fast-forwarded local main).`,
  );
  mkJob(
    "short-sha",
    "ready-for-inspection",
    trustedRepo,
    `Integrated short-sha (${trusted.mainSha.slice(0, 12)}, reran checks).`,
  );
  mkJob(
    "side-branch",
    "ready-for-inspection",
    trustedRepo,
    `Integrated side-branch (${trusted.sideSha}, reran checks).`,
  );
  mkJob(
    "untrusted-src",
    "ready-for-inspection",
    untrustedRepo,
    `Integrated untrusted-src (${untrusted.mainSha}, reran checks).`,
  );
  mkJob(
    "contradictory-job",
    "blocked",
    trustedRepo,
    `Integrated contradictory-job (${trusted.mainSha}, reran checks).`,
  );
  mkJob("applied-job", "ready-for-inspection", trustedRepo);
  mkJob(
    "hold-job",
    "ready-for-inspection",
    trustedRepo,
    "Review hold: file overlap with changes since base.",
  );
  mkJob("parked-job", "parked", trustedRepo);
  mkJob("prepared-job", "prepared", trustedRepo);

  writeFileSync(
    join(runs, "history.jsonl"),
    JSON.stringify({ id: "applied-job", applied: true }) + "\n",
  );

  const data = collectDashboardData({
    runsDir: runs,
    trustedRepo,
    now: 1_700_000_010_000,
    checkPid: () => "stale",
  });
  const byId = new Map(data.jobs.map((j) => [j.id, j]));

  assert.equal(byId.get("merged-ok")?.category, "verified-merged");
  assert.equal(byId.get("merged-ok")?.verifiedSha, trusted.mainSha);
  assert.equal(byId.get("short-sha")?.category, "unverified-merge");
  assert.equal(byId.get("side-branch")?.category, "unverified-merge");
  assert.equal(byId.get("untrusted-src")?.category, "unverified-merge");
  assert.equal(byId.get("contradictory-job")?.category, "contradictory");
  assert.equal(byId.get("applied-job")?.category, "applied");
  assert.equal(byId.get("hold-job")?.category, "review-hold");
  assert.equal(byId.get("parked-job")?.category, "parked");

  assert.equal(data.counts["verified-merged"], 1);
  assert.equal(data.counts.applied, 1);
  assert.equal(data.counts["review-hold"], 1);
  assert.equal(data.counts.parked, 1);
  assert.equal(data.counts.prepared, 1);
});

test("aggregates per-provider usage (marking unknown), picks latest quota balance with quota-after mtime, and survives malformed files", (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const j1 = join(runs, "job-one");
  const j2 = join(runs, "job-bad");
  mkdirSync(j1, { recursive: true });
  mkdirSync(j2, { recursive: true });

  writeFileSync(join(j1, "job.json"), JSON.stringify({ status: "blocked" }));
  writeFileSync(
    join(j1, "calls.jsonl"),
    [
      JSON.stringify({
        role: "codex",
        start: 1_700_000_001_000,
        model: "gpt-5",
      }),
      "{corrupt json line",
      JSON.stringify({
        role: "claude",
        start: 1_700_000_002_000,
        model: "sonnet",
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(j1, "usage.log"),
    [
      "codex build 1700000001000 1000ms tokens 12,500 exit 0",
      "codex build 1700000001500 500ms tokens unknown exit 1",
      "claude build 1700000002000 800ms tokens 3,000 exit 0",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(j1, "quota.jsonl"),
    [
      JSON.stringify({
        role: "codex",
        remaining: { weekly: 80, fiveHour: 60 },
        checkedAt: 1_700_000_001_000,
      }),
      JSON.stringify({
        role: "claude",
        remaining: { weekly: 70, fiveHour: 50 },
        checkedAt: 1_700_000_010_000,
      }),
      "not-json",
    ].join("\n") + "\n",
  );
  const qaPath = join(j1, "quota-after.json");
  writeFileSync(
    qaPath,
    JSON.stringify({
      provider: "codex",
      after: { weekly: 74, fiveHour: 48 },
      hold: "Weekly balance fell",
    }),
  );
  const qaTime = new Date(1_700_000_020_000);
  utimesSync(qaPath, qaTime, qaTime);

  // Malformed job and backlog files must not crash dashboard generation
  writeFileSync(join(j2, "job.json"), "{broken");
  writeFileSync(join(runs, "backlog.json"), "{broken");

  const data = collectDashboardData({
    runsDir: runs,
    trustedRepo: join(root, "missing-repo"),
    now: 1_700_000_030_000,
  });

  assert.equal(data.jobs.length, 1);
  assert.equal(data.usage.codex.tokens, 12500);
  assert.equal(data.usage.codex.unknown, true);
  assert.equal(data.usage.claude.tokens, 3000);
  assert.equal(data.usage.claude.unknown, false);
  assert.equal(data.balances.codex.weekly, 74);
  assert.equal(data.balances.codex.fiveHour, 48);
  assert.equal(data.balances.codex.source, "quota-after.json");
  assert.equal(data.balances.claude.weekly, 70);
  assert.equal(data.balances.claude.source, "quota.jsonl");
  assert.equal(data.balances.gemini.at, null);
  assert.equal(data.backlog.missing, true);

  const html = renderDashboardHtml(data);
  assert.match(html, /12,500 \+ unknown/);
  assert.match(html, /missing telemetry/);
});

test("inspects runs/.checking live, stale, eperm, and garbled without stealing the lock", (t) => {
  const root = makeTempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const activeJob = join(runs, "active-1");
  mkdirSync(activeJob, { recursive: true });
  writeFileSync(
    join(activeJob, "job.json"),
    JSON.stringify({ status: "running" }),
  );

  const lockFile = join(runs, ".checking");
  writeFileSync(
    lockFile,
    JSON.stringify({ pid: 99999, at: 1_700_000_000_000 }),
  );

  const staleData = collectDashboardData({
    runsDir: runs,
    trustedRepo: join(root, "missing"),
    now: 1_700_000_010_000,
    checkPid: () => "stale",
  });
  assert.equal(staleData.lock.state, "stale");
  assert.equal(staleData.jobs[0]?.category, "stale");
  assert.equal(existsSync(lockFile), true);

  const epermData = collectDashboardData({
    runsDir: runs,
    trustedRepo: join(root, "missing"),
    now: 1_700_000_010_000,
    checkPid: () => "eperm",
  });
  assert.equal(epermData.lock.state, "unknown-owner");

  writeFileSync(lockFile, "garbled-lock-data");
  const garbledData = collectDashboardData({
    runsDir: runs,
    trustedRepo: join(root, "missing"),
    now: 1_700_000_010_000,
  });
  assert.equal(garbledData.lock.state, "unknown-owner");
  assert.equal(readFileSync(lockFile, "utf8"), "garbled-lock-data");
});

test("shows the last design decision without leaking prompts or trusting markup", (t) => {
  const runsDir = makeTempDir();
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  writeFileSync(
    join(runsDir, "refinement.json"),
    JSON.stringify({
      updatedAt: Date.now(),
      state: "held",
      planner: "claude",
      reviewer: "grok",
      number: 83,
      tokens: 2345,
      reason: "<script>bad</script>",
      prompt: "private-design-text",
    }),
  );
  const html = renderDashboardHtml(collectDashboardData({ runsDir }));
  assert.match(html, /Latest issue refinement/);
  assert.match(html, /Review by grok/);
  assert.match(html, /2,345 reported tokens/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /private-design-text|<script>/);
});

test("a newly queued issue no longer appears among unassigned candidates", (t) => {
  const runsDir = makeTempDir();
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const url = "https://github.com/kylirh/dark-war/issues/48";
  writeFileSync(
    join(runsDir, "backlog.json"),
    JSON.stringify({ next: [{ url, number: 48, title: "Light" }] }),
  );
  mkdirSync(join(runsDir, "new-job"));
  writeFileSync(
    join(runsDir, "new-job", "job.json"),
    JSON.stringify({ issue: url, status: "queued" }),
  );
  const data = collectDashboardData({ runsDir });
  assert.equal(data.counts.queued, 1);
  assert.equal(data.backlog.next.length, 0);
});
