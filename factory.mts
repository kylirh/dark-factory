#!/usr/bin/env node
/** Local jobs for trusted repositories. No daemon, push, merge, or automatic model calls. */
import { agent } from "./agents.mts";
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
const [command, id, ...args] = process.argv.slice(2);
const usage =
  "factory new ID REPO SHA GOAL | status | brief ID | check ID | review ID | agent ID codex|claude|gemini [--run-included]";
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
          job.status === "checks-passed" &&
          job.tree !== snapshot(join(root, name));
        console.log(
          name,
          stale ? "recheck" : job.status,
          job.base.slice(0, 10),
          job.goal,
        );
      }
    }
    return;
  }
  if (!id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw Error(usage);
  const dir = join(root, id),
    cwd = join(dir, "work"),
    file = join(dir, "job.json");
  if (command === "new") {
    const [source, base, goal] = args;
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
      JSON.stringify({ goal, base, status: "prepared" }, null, 2),
    );
    writeFileSync(
      join(dir, "brief.md"),
      [
        goal,
        "Base " + base,
        "Follow AGENTS.md. Keep changes local. Stop for unclear scope or failing checks.",
        "Acceptance and adjacent regression to verify (fill in before work):",
        "",
      ].join("\n"),
    );
    console.log(cwd);
    return;
  }
  const job = JSON.parse(readFileSync(file, "utf8"));
  const brief = readFileSync(join(dir, "brief.md"), "utf8");
  if (command === "brief") {
    console.log(brief, cwd);
    return;
  }
  if (command === "review") {
    console.log(
      brief,
      git(cwd, "status", "--short"),
      git(cwd, "diff", "--stat", job.base),
    );
    console.log(
      "Inspect untracked files separately before sharing. Tracked patch follows.",
    );
    console.log(git(cwd, "diff", job.base));
    return;
  }
  if (command === "agent" && args.length === 1) {
    agent(dir, args[0], false);
    return;
  }
  const execute =
    command === "agent" && args[1] === "--run-included" && args.length === 2;
  if (!execute && command !== "check") throw Error(usage);
  const lock = join(root, ".checking");
  closeSync(openSync(lock, "wx"));
  const save = (status: string): void => {
    job.status = status;
    writeFileSync(file, JSON.stringify(job, null, 2));
  };
  try {
    if (execute) {
      agent(dir, args[0], true);
      if (args[0] === "codex") save("needs-check");
      return;
    }
    save("checking");
    const before = snapshot(dir);
    const log = join(dir, "checks.log");
    const fd = openSync(log, "w");
    try {
      for (const parts of [
        ["npm", "ci"],
        ["npm", "run", "type-check"],
        ["npm", "test"],
        ["npm", "run", "build:ts"],
        ["npm", "run", "build:web"],
        ["git", "diff", "--check", job.base],
      ]) {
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
    job.tree = snapshot(dir);
    if (before !== job.tree)
      throw Error("Source changed while checking. Inspect changes and rerun.");
    save("checks-passed");
    console.log("Review behavior and diff before acceptance.", log);
  } catch (e) {
    if (!execute) save("failed");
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
