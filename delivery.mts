/** Publish a checked tree through a PR. Never retry a remote write on ambiguous failure. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { writeJson } from "./lock.mts";

const repo = "kylirh/dark-war";
const url = "https://github.com/" + repo;
const sha = /^[a-f0-9]{40}$/;
function requireProof(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    timeout: 60000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}
function api(path: string, ...args: string[]) {
  return JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "repos/" + repo + "/" + path,
        ...args,
      ],
      {
        cwd: import.meta.dirname,
        timeout: 30000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
}
interface Intent {
  base: string;
  head: string;
  tree: string;
  branch: string;
  issue: number;
  close: boolean;
  pr?: number;
}
export function issueNumber(issue: unknown): number {
  const n = Number(String(issue).split("/").pop());
  requireProof(
    Number.isSafeInteger(n) && n > 0 && issue === url + "/issues/" + n,
    "Expected a Dark War issue",
  );
  return n;
}
export function checkRun(run: any, head: string, branch: string): boolean {
  return (
    run?.head_sha === head &&
    run.head_branch === branch &&
    run.head_repository?.full_name === repo &&
    run.name === "CI" &&
    run.event === "pull_request" &&
    run.conclusion === "success"
  );
}
function waitForCI(i: Intent) {
  const end = Date.now() + 360000;
  do {
    const run = api(
      "actions/workflows/ci.yml/runs?event=pull_request&head_sha=" + i.head,
    ).workflow_runs.find((r: any) => r.head_branch === i.branch);
    if (run?.status === "completed") {
      requireProof(
        checkRun(run, i.head, i.branch) &&
          api("actions/runs/" + run.id + "/jobs").jobs.some(
            (j: any) =>
              j.head_sha === i.head &&
              j.name === "build-and-test" &&
              j.conclusion === "success",
          ),
        "PR checks did not pass",
      );
      return;
    }
    execFileSync("sleep", ["8"]);
  } while (Date.now() < end);
  throw Error("PR checks timed out");
}
function identify(i: Intent) {
  const p = api("pulls/" + i.pr);
  requireProof(
    p.base.repo.full_name === repo &&
      p.base.ref === "main" &&
      p.head.repo.full_name === repo &&
      p.head.ref === i.branch &&
      p.head.sha === i.head,
    "PR identity changed",
  );
  return p;
}
export function publish(
  dir: string,
  cwd: string,
  base: string,
  head: string,
  tree: string,
  issue: number,
  close: boolean,
) {
  const file = join(dir, "delivery.json");
  const branch = "factory/" + basename(dir) + "-" + head.slice(0, 12);
  const i: Intent = { base, head, tree, branch, issue, close };
  writeFileSync(file, JSON.stringify(i), { flag: "wx", mode: 0o600 });
  const info = api("issues/" + issue);
  requireProof(
    !info.pull_request && info.state === "open",
    "Issue no longer open",
  );
  git(
    cwd,
    "push",
    "--force-with-lease=refs/heads/" + branch + ":",
    "origin",
    head + ":refs/heads/" + branch,
  );
  const title = "feat(factory): " + basename(dir).replaceAll("-", " ");
  const p = api(
    "pulls",
    "-f",
    "base=main",
    "-f",
    "head=" + branch,
    "-f",
    "title=" + title,
    "-f",
    "body=Refs #" +
      issue +
      "\n\nVerified locally with type checks, tests and desktop and web builds.",
  );
  requireProof(Number.isSafeInteger(p.number), "Missing PR number");
  i.pr = p.number;
  writeJson(file, i);
  waitForCI(i);
  requireProof(
    identify(i).base.sha === base &&
      git(cwd, "ls-remote", "origin", "refs/heads/main") ===
        base + "\trefs/heads/main",
    "Main advanced during CI",
  );
  const result = api(
    "pulls/" + i.pr + "/merge",
    "-X",
    "PUT",
    "-f",
    "merge_method=merge",
    "-f",
    "sha=" + head,
    "-f",
    "commit_title=" + title + " (#" + i.pr + ")",
    "-f",
    "commit_message=Refs #" + issue,
  );
  requireProof(result.merged, "PR merge declined");
  return reconcile(dir);
}

/** Only resume post-merge work. A pending PR must be inspected by the operator. */
export function reconcile(dir: string) {
  const i: Intent = JSON.parse(
    readFileSync(join(dir, "delivery.json"), "utf8"),
  );
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
  const source = resolve(import.meta.dirname, "../dark-war");
  requireProof(
    job.source === source &&
      git(source, "remote", "get-url", "origin") === url + ".git" &&
      git(source, "remote", "get-url", "--push", "origin") === url + ".git",
    "Unexpected repository",
  );
  requireProof(
    [i.head, i.tree, i.base].every((s) => sha.test(s)) &&
      i.branch === "factory/" + basename(dir) + "-" + i.head.slice(0, 12) &&
      i.issue === issueNumber(job.issue),
    "Invalid intent",
  );
  if (!i.pr) {
    const found = api(
      "pulls?state=closed&base=main&head=kylirh:" + i.branch,
    ).filter((p: any) => p.merged_at && p.head.sha === i.head);
    requireProof(found.length === 1, "No unique merged PR");
    i.pr = found[0].number;
  }
  requireProof(Number.isSafeInteger(i.pr), "Invalid PR number");
  const p = identify(i),
    commit = p.merge_commit_sha;
  requireProof(p.merged && sha.test(commit), "Unconfirmed merge");
  git(
    source,
    "fetch",
    "--no-tags",
    "origin",
    "refs/heads/main:refs/remotes/origin/main",
  );
  git(source, "merge-base", "--is-ancestor", commit, "origin/main");
  requireProof(
    git(source, "show", "-s", "--format=%P %T", commit) ===
      i.base + " " + i.head + " " + i.tree,
    "Unexpected merge parents or tree",
  );
  requireProof(
    git(source, "symbolic-ref", "HEAD") === "refs/heads/main" &&
      !git(source, "status", "--porcelain"),
    "Main busy after PR merge",
  );
  git(source, "merge", "--ff-only", "origin/main");
  requireProof(
    git(source, "rev-parse", "HEAD") ===
      git(source, "rev-parse", "origin/main"),
    "Main diverged",
  );
  if (i.close === true) {
    const state = api("issues/" + i.issue);
    requireProof(!state.pull_request, "Expected an issue");
    if (state.state === "open")
      api(
        "issues/" + i.issue,
        "-X",
        "PATCH",
        "-f",
        "state=closed",
        "-f",
        "state_reason=completed",
      );
    const closed = api("issues/" + i.issue);
    requireProof(
      closed.state === "closed" && closed.state_reason === "completed",
      "Issue completion not confirmed",
    );
  }
  const ref = "refs/heads/" + i.branch;
  const live = () => git(source, "ls-remote", "--heads", "origin", ref);
  if (live()) {
    requireProof(live() === i.head + "\t" + ref, "Branch changed after merge");
    git(
      source,
      "push",
      "--force-with-lease=" + ref + ":" + i.head,
      "origin",
      ":" + ref,
    );
  }
  requireProof(!live(), "Branch cleanup pending");
  const tracking = "refs/remotes/origin/" + i.branch;
  if (existsSync(join(source, ".git", tracking)))
    git(source, "update-ref", "-d", tracking, i.head);
  const proof = { ...i, commit, url: url + "/pull/" + i.pr };
  writeJson(join(dir, "merged.json"), proof);
  return proof;
}
