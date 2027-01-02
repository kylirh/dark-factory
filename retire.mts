/** Retire only a verified PR's unchanged, isolated work. Keep accounting in shared history. */
import {
  existsSync,
  lstatSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { reconcile } from "./delivery.mts";
import { record } from "./routing.mts";
import { snapshot } from "./factory.mts";
import { acquire } from "./lock.mts";
import { pathToFileURL } from "node:url";

const names = new Set([
  "job.json",
  "brief.md",
  "issue.md",
  "report.md",
  "calls.jsonl",
  "outcomes.jsonl",
  "checks.log",
  "usage.log",
  "quota.jsonl",
  "quota-after.json",
  "progress.json",
  "routing.json",
  "review-source.json",
  "delivery.json",
  "merged.json",
  "integration.log",
  "integration-result.txt",
  "integration-intent.json",
  "batch.json",
  "overnight.log",
  "morning.md",
  "auto.json",
]);
const generated =
  /^(?:design-[a-f0-9-]+\.json|route-\d+\.json|[a-f0-9]{64}\.patch|(?:grok|claude|codex|gemini)-\d+\.log)$/;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, timeout: 30000, encoding: "utf8" }).trim();
export function checkWorkspace(dir: string, base: string, tree: string) {
  const cwd = join(dir, "work"),
    id = basename(dir);
  if (
    realpathSync(cwd) !== cwd ||
    !lstatSync(join(cwd, ".git")).isDirectory() ||
    git(cwd, "rev-parse", "--show-toplevel") !== cwd ||
    git(cwd, "rev-parse", "--absolute-git-dir") !== join(cwd, ".git")
  )
    throw Error("Unexpected work directory");
  for (const n of readdirSync(dir)) {
    if (n === "work") continue;
    if (
      !lstatSync(join(dir, n)).isFile() ||
      (!names.has(n) && !generated.test(n))
    )
      throw Error("Unrecognized job artifact " + n);
  }
  const refs = git(
    cwd,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ).split("\n");
  if (
    refs.length !== 2 ||
    !refs.includes("refs/heads/main " + base) ||
    !refs.includes("refs/heads/factory/" + id + " " + base) ||
    git(cwd, "branch", "--show-current") !== "factory/" + id ||
    git(cwd, "remote") ||
    git(cwd, "diff", "--cached", "--name-only") ||
    git(cwd, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((s) => s.startsWith("worktree ")).length !== 1 ||
    snapshot(dir) !== tree
  )
    throw Error("Preserving changed work or refs");
  const ignored = git(
    cwd,
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  )
    .split("\0")
    .filter(Boolean);
  for (const file of ignored)
    if (
      !/^(node_modules\/|apps\/web\/dist\/|app\/(game\.js(\.map)?|server-bundle\.js))$/.test(
        file,
      )
    )
      throw Error("Unexpected ignored file " + file);
}

/** Caller holds the queue lock. No cleanup from a job status or commit message alone. */
export function retire(dir: string) {
  const id = basename(dir);
  if (
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) ||
    dir !== join(import.meta.dirname, "runs", id) ||
    realpathSync(dir) !== dir
  )
    throw Error("Unexpected job directory");
  const text = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
  const job = JSON.parse(text("job.json"));
  if (
    !["ready-for-inspection", "integrated", "review-required"].includes(
      job.status,
    ) ||
    !existsSync(join(dir, "delivery.json"))
  )
    throw Error("Job not ready for retirement");
  checkWorkspace(dir, job.base, job.tree);
  const proof = reconcile(dir);
  const files = git(
    join(dir, "work"),
    "diff",
    "--name-only",
    job.base,
    job.tree,
  ).split("\n");
  if (
    !files.length ||
    files.some(
      (f) =>
        !job.approval.paths.includes(f) ||
        git(job.source, "rev-parse", proof.commit + ":" + f) !==
          git(join(dir, "work"), "rev-parse", job.tree + ":" + f),
    )
  )
    throw Error("Merged changes do not match checked files");
  const decision = JSON.parse(text("routing.json") || "{}");
  const calls = text("calls.jsonl")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((c) => c.mode !== "review");
  const usage = text("usage.log").trim().split("\n").filter(Boolean);
  const receipt = {
    issue: job.issue,
    goal: job.goal.slice(0, 180),
    url: proof.url,
    starts: calls.map((c) => c.start),
    provider: decision.selected?.provider,
    model: decision.selected?.model,
    rationale: decision.rationale,
    usage,
  };
  checkWorkspace(dir, job.base, job.tree);
  const history = join(dir, "../history.jsonl");
  const recorded =
    existsSync(history) &&
    readFileSync(history, "utf8")
      .split("\n")
      .filter(Boolean)
      .some((line) => {
        const row = JSON.parse(line);
        return row.commit === proof.commit && row.receipt && row.id === id;
      });
  if (!recorded) record(dir, { applied: true, commit: proof.commit, receipt });
  rmSync(dir, { recursive: true });
  return proof.url;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root = join(import.meta.dirname, "runs"),
    release = acquire(root);
  try {
    for (const id of process.argv.slice(2))
      console.log(id, retire(resolve(root, id)));
  } finally {
    release();
  }
}
