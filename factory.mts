#!/usr/bin/env node
/** Local jobs for trusted repositories. No daemon, push, merge, or unapproved model calls. */
import {
  digest,
  schedule,
  startTime,
  removeSchedule,
  startWindowMs,
} from "./schedule.mts";
import { issue, approve, next, executeJob } from "./queue.mts";
import { agent } from "./agents.mts";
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
import { resolve, join } from "node:path";

const root = join(import.meta.dirname, "runs");
const [command, operand, ...args] = process.argv.slice(2);
const usage =
  "factory issue ID REPO NUMBER SCOPE | approve ID FILE... [--fix] [--review | --claude-builder] | schedule ID YYYY-MM-DDTHH:mm --run-included | cancel ID | unqueue ID | next [--run-included] | new ID REPO SHA GOAL | status | brief ID | check ID [--skip-install] | review ID | agent ID codex|claude|gemini [--run-included]";
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8_000_000,
  }).trimEnd();
}
// Build a temporary index so status also notices edits to untracked files.
function snapshot(dir: string): string {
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
function main(): void {
  if (!command || command === "help") {
    console.log(usage);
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
              ? (Date.now() >= job.at + startWindowMs
                  ? "missed"
                  : "scheduled") +
                " " +
                new Date(job.at).toLocaleString()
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
    mkdirSync(root, { recursive: true });
    mkdirSync(dir);
    execFileSync("git", [
      "clone",
      "--quiet",
      "--no-hardlinks",
      "--no-checkout",
      "--",
      resolve(source),
      cwd,
    ]);
    git(cwd, "switch", "--quiet", "-c", "factory/" + id, base);
    git(cwd, "remote", "remove", "origin");
    writeFileSync(
      file,
      JSON.stringify(
        { goal, base, issue: ticket?.url, status: "prepared" },
        null,
        2,
      ),
    );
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
  const fire = command === "fire";
  if (fire) {
    if (job.status !== "scheduled" || args[0] !== digest(job))
      throw Error("Schedule changed or consumed.");
    if (Date.now() < job.at) {
      console.log(id, "waiting until", new Date(job.at).toString());
      return;
    }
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
  if (command === "agent" && args.length === 1) {
    agent(dir, args[0], false);
    return;
  }
  const execute =
    command === "agent" && args[1] === "--run-included" && args.length === 2;
  const skipInstall =
    command === "check" && args.length === 1 && args[0] === "--skip-install";
  if (
    !queued &&
    !fire &&
    command !== "schedule" &&
    command !== "cancel" &&
    !execute &&
    !(command === "check" && (args.length === 0 || skipInstall)) &&
    command !== "approve" &&
    command !== "unqueue"
  )
    throw Error(usage);
  const lock = join(root, ".checking");
  closeSync(openSync(lock, "wx"));
  const save = (status: string): void => {
    job.status = status;
    writeFileSync(file, JSON.stringify(job, null, 2));
  };
  try {
    if (readFileSync(file, "utf8") !== JSON.stringify(job, null, 2))
      throw Error("Job changed. Retry.");
    if (command === "schedule") {
      if (
        job.status !== "queued" ||
        job.approval.builder !== "codex" ||
        job.approval.fix ||
        job.approval.review ||
        args.length !== 2 ||
        args[1] !== "--run-included"
      )
        throw Error(
          "Schedule one queued Codex job with --run-included and no fix or review.",
        );
      job.at = startTime(args[0]);
      save("scheduled");
      try {
        schedule(dir, digest(job), job.at);
      } catch (error) {
        delete job.at;
        save("queued");
        throw error;
      }
      console.log(id, "scheduled", new Date(job.at).toString());
      return;
    }
    if (fire || command === "cancel") {
      if (job.status !== "scheduled") throw Error("No pending schedule.");
      const stamp = digest(job);
      const missed = Date.now() >= job.at + startWindowMs;
      delete job.at;
      if (!fire || missed) delete job.approval;
      save(!fire ? "prepared" : missed ? "missed" : "running");
      removeSchedule(dir, stamp, !fire);
      if (!fire) return;
      if (missed) {
        console.log(id, "missed start window");
        return;
      }
    } else if (job.status === "scheduled")
      throw Error("Cancel the schedule first.");
    if (command === "unqueue") {
      if (job.status !== "queued")
        throw Error("Only a queued job can be unqueued.");
      delete job.approval;
      save("prepared");
      return;
    }
    if (queued && job.status !== "queued")
      throw Error("Job is no longer queued.");
    if (!queued && job.status === "queued")
      throw Error("Use next for queued jobs.");
    if (command === "approve") {
      if (job.status !== "prepared")
        throw Error("Only prepared jobs can be queued.");
      job.approval = approve(brief, args);
      save("queued");
      console.log(id, job.status);
      return;
    }
    if (execute) {
      agent(dir, args[0], true);
      if (args[0] === "codex") save("needs-check");
      return;
    }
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
      const before = snapshot(dir);
      const log = join(dir, "checks.log");
      const fd = openSync(log, "w");
      const steps = [
        ...(reuseInstall ? [] : [["npm", "ci"]]),
        ["npm", "run", "type-check"],
        ["npm", "test"],
        ["npm", "run", "build:ts"],
        ["npm", "run", "build:web"],
        ["git", "diff", "--check", job.base, before],
      ];
      try {
        for (const parts of steps) {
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
          if (result.status !== 0)
            throw Error("Stopped at " + parts.join(" ") + ". See " + log);
        }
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
    if (queued || fire) {
      executeJob(dir, job.approval, job.base, save, () => snapshot(dir), check);
      console.log(id, job.status, join(dir, "report.md"));
      return;
    }
    check(skipInstall);
    save("checks-passed");
    console.log(
      "Review behavior and diff before acceptance.",
      join(dir, "checks.log"),
    );
  } catch (e) {
    if (command === "check" && job.status === "checking") save("failed");
    throw e;
  } finally {
    unlinkSync(lock);
  }
}
try {
  main();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
