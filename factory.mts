#!/usr/bin/env node
/** Local jobs for trusted repositories. No daemon, push, merge, or unapproved model calls. */
import {
  issue,
  approve,
  pending,
  next,
  executeJob,
  VerificationError,
} from "./queue.mts";
import {
  discover,
  preview,
  route,
  record,
  type RouteRestrictions,
} from "./routing.mts";
import { overnight } from "./schedule.mts";
import { acquire, writeJson } from "./lock.mts";
import { verifyQueuedBuild } from "./backlog.mts";
import { agent } from "./agents.mts";
import { captureScreenshot } from "./screenshot.mts";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  openSync,
  closeSync,
  unlinkSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";

const root = join(import.meta.dirname, "runs");
const [command, operand, ...args] = process.argv.slice(2);
const usage =
  "factory doctor | plan | explain ID | issue ID REPO NUMBER SCOPE | approve ID PATH... [--complete-issue NUMBER] [--builder auto|codex|claude|gemini|grok] [--model ID] [--strategy economy|balanced|quality] [--reviewer codex|claude|gemini|grok] [--fix] [--screenshot] | schedule ID YYYY-MM-DDTHH:mm [ID ...] [--resilient] [--exclude=PROVIDER[,...]] [--tokens=N] [--merge-low-risk] --run-included | cancel ID | unqueue ID | next [--run-included] | new ID REPO SHA GOAL | status | brief ID | check ID [--skip-install] | screenshot ID | review ID | apply ID [REPO] | agent ID codex|claude|gemini|grok [--run-included]";
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8_000_000,
  }).trimEnd();
}
// Build a temporary index so status also notices edits to untracked files.
export function snapshot(dir: string): string {
  const cwd = join(dir, "work"),
    index = join(dir, "index-" + process.pid);
  const run = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_INDEX_FILE: index },
    }).trim();
  try {
    run("read-tree", "HEAD");
    run("add", "-A");
    return run("write-tree");
  } finally {
    if (existsSync(index)) unlinkSync(index);
  }
}
async function main(): Promise<void> {
  if (!command || command === "help") {
    console.log(usage);
    return;
  }
  if (command === "doctor") {
    console.log(JSON.stringify(await discover(import.meta.dirname), null, 2));
    return;
  }
  if (command === "plan") {
    const jobs = pending(root);
    if (!jobs.length) {
      console.log("Queue empty.");
      return;
    }
    const decisions = await preview(
      root,
      jobs.map((j) => j.approval),
    );
    console.table(
      jobs.map(({ id }, i) => {
        const { selected, rationale } = decisions[i];
        return {
          id,
          provider: selected?.provider,
          model: selected?.model,
          score: selected?.score,
          priorJobs: selected?.recentJobs,
          estimate: selected?.explanation,
          rationale,
        };
      }),
    );
    return;
  }
  if (command === "status") {
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      const file = join(root, name, "job.json");
      if (existsSync(file)) {
        const job = JSON.parse(readFileSync(file, "utf8"));
        const stale =
          ["checks-passed", "ready-for-inspection", "review-required"].includes(
            job.status,
          ) && job.tree !== snapshot(join(root, name));
        console.log(
          name,
          stale
            ? "recheck"
            : job.status === "scheduled"
              ? "scheduled " + new Date(job.at).toLocaleString()
              : job.status,
          job.base.slice(0, 10),
          job.goal,
        );
      }
    }
    return;
  }
  const queued = command === "next";
  if (queued && (args.length || (operand && operand !== "--run-included")))
    throw Error(usage);
  const id = queued ? next(root) : operand;
  if (queued && !id) {
    console.log("Queue empty.");
    return;
  }
  if (!id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw Error(usage);
  const dir = join(root, id),
    cwd = join(dir, "work"),
    file = join(dir, "job.json");
  if (["schedule", "fire", "cancel"].includes(command)) {
    const release = acquire(root);
    try {
      await overnight(root, command, id, args, async (folder, restrictions) =>
        runVerified(folder, true, false, restrictions),
      );
    } finally {
      release();
    }
    return;
  }
  if (command === "new" || command === "issue") {
    const [source, ref, goal] = args;
    const ticket = command === "issue" ? issue(source, ref) : undefined;
    const base = ticket ? git(source, "rev-parse", "HEAD") : ref;
    if (
      !source ||
      !goal?.trim() ||
      !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ||
      git(source, "rev-parse", "--verify", base + "^{commit}") !== base
    )
      throw Error(usage);
    const sourcePath = resolve(source);
    mkdirSync(root, { recursive: true });
    if (
      existsSync(join(root, "history.jsonl")) &&
      (await import("./receipts.mts")).receipts(root).some((r) => r.id === id)
    )
      throw Error("Already delivered. Choose a new job ID.");
    mkdirSync(dir);
    execFileSync("git", [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--",
      sourcePath,
      cwd,
    ]);
    git(cwd, "switch", "--quiet", "-c", "factory/" + id, base);
    git(cwd, "remote", "remove", "origin");
    writeJson(file, {
      goal,
      base,
      source: sourcePath,
      issue: ticket?.url,
      status: "prepared",
    });
    if (ticket)
      writeFileSync(
        join(dir, "issue.md"),
        ticket.url + "\n" + ticket.title + "\n\n" + ticket.body,
      );
    writeFileSync(
      join(dir, "brief.md"),
      [
        goal,
        "Base " + base,
        "Follow AGENTS.md. Keep changes local. Stop for unclear scope or failing checks.",
        ticket
          ? "Reference " +
            ticket.url +
            ". Only the local scope above is authorized. Do not fetch issue text."
          : "Acceptance and adjacent regression to verify (fill in before work):",
        "",
      ].join("\n"),
    );
    console.log(cwd);
    return;
  }
  const job = JSON.parse(readFileSync(file, "utf8"));
  const brief = readFileSync(join(dir, "brief.md"), "utf8");
  if (command === "explain") {
    if (!job.approval) throw Error("Approve the job first.");
    console.log(JSON.stringify(await route(dir, job.approval), null, 2));
    return;
  }
  if (queued && operand !== "--run-included") {
    console.log(id, job.approval);
    return;
  }
  if (command === "brief") {
    console.log(brief, cwd);
    return;
  }
  if (command === "review") {
    const tree = snapshot(dir);
    console.log(
      brief,
      git(cwd, "status", "--short"),
      git(cwd, "diff", "--stat", job.base, tree),
    );
    console.log("Patch including nonignored new files follows.");
    console.log(git(cwd, "diff", job.base, tree));
    return;
  }
  if (command === "screenshot") {
    if (args.length) throw Error(usage);
    const out = await captureScreenshot(dir);
    console.log(out);
    return;
  }
  if (command === "apply") {
    if (args.length > 1) throw Error(usage);
    const verified = [
      "checks-passed",
      "ready-for-inspection",
      "review-required",
    ];
    if (!verified.includes(job.status) || job.tree !== snapshot(dir))
      throw Error(
        "Job must be verified and unchanged before apply. Run check first.",
      );
    if (!args[0] && !job.source)
      throw Error("Pass the target repository explicitly.");
    const target = resolve(args[0] ?? job.source);
    if (!target || !existsSync(join(target, ".git")))
      throw Error("Target repository not found. Pass REPO explicitly.");
    if (git(target, "status", "--porcelain"))
      throw Error(
        "Target repository has uncommitted changes. Clean or stash before apply.",
      );
    const patch = execFileSync(
      "git",
      ["diff", "--binary", "--no-ext-diff", job.base, job.tree],
      { cwd, maxBuffer: 16_000_000 },
    );
    if (!patch.length) throw Error("No changes to apply.");
    const applied = spawnSync("git", ["apply", "--3way"], {
      cwd: target,
      input: patch,
      encoding: "utf8",
    });
    if (applied.status !== 0)
      throw Error(
        "git apply --3way failed. Resolve or rebase manually:\n" +
          (applied.stderr || applied.stdout),
      );
    record(dir, { applied: true });
    console.log("Applied verified patch to", target);
    console.log(git(target, "status", "--short"));
    return;
  }
  if (
    command === "agent" &&
    args.length === 1 &&
    !job.approval?.designReviewer &&
    job.designReview === undefined
  ) {
    await agent(dir, args[0], false);
    return;
  }
  const execute =
    command === "agent" && args[1] === "--run-included" && args.length === 2;
  const skipInstall =
    command === "check" && args.length === 1 && args[0] === "--skip-install";
  if (
    !queued &&
    !execute &&
    !(command === "check" && (args.length === 0 || skipInstall)) &&
    command !== "approve" &&
    command !== "unqueue"
  )
    throw Error(usage);
  const release = acquire(root);
  const save = (status: string): void => {
    job.status = status;
    writeJson(file, job);
  };
  try {
    if (readFileSync(file, "utf8") !== JSON.stringify(job, null, 2))
      throw Error("Job changed. Retry.");
    if (job.status === "scheduled") throw Error("Cancel the schedule first.");
    if (command === "unqueue") {
      if (job.status !== "queued" && job.status !== "parked")
        throw Error("Only a queued or parked job can be unqueued.");
      delete job.approval;
      delete job.designReview;
      save("prepared");
      return;
    }
    if (job.status === "parked") throw Error("Unqueue the parked job first.");
    if (queued && job.status !== "queued")
      throw Error("Job is no longer queued.");
    if (!queued && job.status === "queued")
      throw Error("Use next for queued jobs.");
    if (command === "approve") {
      if (job.status !== "prepared")
        throw Error("Only prepared jobs can be queued.");
      job.approval = approve(brief, args);
      if (
        job.approval.completeIssue &&
        job.issue !==
          "https://github.com/kylirh/dark-war/issues/" +
            job.approval.completeIssue
      )
        throw Error("Completion must match the imported issue.");
      save("queued");
      console.log(id, job.status);
      return;
    }
    if (execute) {
      if (job.designReview !== undefined || job.approval?.designReviewer)
        throw Error("Reviewed designs require the approved queue.");
      await agent(dir, args[0], true);
      if (args[0] === "codex") save("needs-check");
      return;
    }
    await runVerified(dir, queued, skipInstall);
  } finally {
    release();
  }
}

export async function runVerified(
  dir: string,
  queued: boolean,
  skipInstall: boolean,
  restrictions?: RouteRestrictions,
  formattedTree?: (tree: string) => void,
): Promise<void> {
  const file = join(dir, "job.json"),
    cwd = join(dir, "work");
  const job = JSON.parse(readFileSync(file, "utf8"));
  const save = (status: string): void => {
    job.status = status;
    writeJson(file, job);
  };
  try {
    const lockHash = (): string | null => {
      const lockfile = join(cwd, "package-lock.json");
      return existsSync(lockfile)
        ? createHash("sha256").update(readFileSync(lockfile)).digest("hex")
        : null;
    };
    const check = (reuseInstall = false): void => {
      const currentLock = lockHash();
      if (reuseInstall) {
        if (!existsSync(join(cwd, "node_modules")))
          throw Error(
            "Cannot --skip-install without node_modules. Run check without --skip-install first.",
          );
        if (currentLock !== null && job.lockHash !== currentLock)
          throw Error(
            "package-lock.json changed since last install. Run check without --skip-install.",
          );
      }
      save("checking");
      let before = snapshot(dir);
      const log = join(dir, "checks.log");

      const formatted = git(
        cwd,
        "diff",
        "--name-only",
        "--diff-filter=ACMR",
        "-z",
        job.base,
        before,
      )
        .split("\0")
        .filter((p) => /\.(ts|js|mjs|css|ya?ml|json|md)$/.test(p));
      const fd = openSync(log, "w");
      try {
        const isIsolatedVerification = (parts: string[]): boolean =>
          (parts[0] === "npm" &&
            (parts[1] === "test" ||
              (parts[1] === "run" &&
                ["type-check", "build:ts", "build:web"].includes(parts[2])))) ||
          (parts[0].endsWith("/node_modules/.bin/prettier") &&
            (parts[1] === "--write" || parts[1] === "--check")) ||
          (parts[0] === "git" && parts[1] === "diff" && parts[2] === "--check");
        const step = (...parts: string[]): void => {
          console.log(parts.join(" "));
          const start = Date.now();
          const result = spawnSync(parts[0], parts.slice(1), {
            cwd,
            stdio: ["ignore", fd, fd],
            timeout: 600000,
          });
          writeFileSync(
            fd,
            JSON.stringify({
              parts,
              ms: Date.now() - start,
              status: result.status,
            }) + "\n",
          );
          if (result.status !== 0) {
            const msg = "Stopped at " + parts.join(" ") + ". See " + log;
            if (isIsolatedVerification(parts)) throw new VerificationError(msg);
            throw Error(msg);
          }
        };
        if (!reuseInstall) step("npm", "ci");
        if (formatted.length && existsSync(join(cwd, "package.json"))) {
          const prettier = join(cwd, "node_modules/.bin/prettier");
          if (queued || formattedTree) {
            if (snapshot(dir) !== before)
              throw Error("Source changed during install.");
            step(prettier, "--write", "--", ...formatted);
            const after = snapshot(dir);
            const changes = git(
              cwd,
              "diff",
              "--no-renames",
              "--name-only",
              "-z",
              before,
              after,
            )
              .split("\0")
              .filter(Boolean);
            if (
              changes.some((p) => !formatted.includes(p)) ||
              after === git(cwd, "rev-parse", job.base + "^{tree}")
            )
              throw Error("Unexpected formatter edits or empty patch.");
            before = after;
          }
          step(prettier, "--check", "--", ...formatted);
        }
        formattedTree?.(before);
        step("npm", "run", "type-check");
        step("npm", "test");
        step("npm", "run", "build:ts");
        step("npm", "run", "build:web");
        step("git", "diff", "--check", job.base, before);
      } finally {
        closeSync(fd);
      }
      if (!reuseInstall) job.lockHash = currentLock;
      job.tree = snapshot(dir);
      if (before !== job.tree)
        throw Error(
          "Source changed while checking. Inspect changes and rerun.",
        );
    };
    if (queued) {
      if (job.designReview !== undefined || job.approval?.designReviewer) {
        if (!["queued", "running"].includes(job.status))
          throw Error("Expected queued or scheduled build.");
        save("running");
        try {
          verifyQueuedBuild(dir, job);
        } catch (error) {
          job.blockedDesign = job.designReview?.digest;
          save("blocked");
          writeFileSync(
            join(dir, "report.md"),
            "# Blocked before provider launch — " + String(error) + "\n",
          );
          throw error;
        }
      }
      await executeJob(
        dir,
        job.approval,
        job.base,
        save,
        () => snapshot(dir),
        check,
        () => captureScreenshot(dir),
        restrictions,
      );
      console.log(job.status, join(dir, "report.md"));
      return;
    }
    check(skipInstall);
    save("checks-passed");
    console.log(
      "Review behavior and diff before acceptance.",
      join(dir, "checks.log"),
    );
  } catch (e) {
    if (!queued && job.status === "checking") save("failed");
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try {
    await main();
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
