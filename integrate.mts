/** Safe, bounded integration of verified low-risk factory jobs onto Dark War main. */
import { SENSITIVE_PATH, type Approval } from "./queue.mts";
import { record } from "./routing.mts";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const TRUSTED_ORIGIN = "https://github.com/kylirh/dark-war.git";
const MAX_CHANGED_LINES = 400;
const STEP_TIMEOUT_MS = 600_000;
const GIT_TIMEOUT_MS = 120_000;
const JOB_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HEX_OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_REL_PATH = /^([\w.-]+\/)*[\w.-]+$/;
const GLOB_CHARS = /[*?[\]{}]/;
const PACKAGE_FILE =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(lock|workspace)\.ya?ml|bun\.lockb?|\.(npmrc|yarnrc(\.ya?ml)?))$/;

const ALLOWED_EXACT_FILES = new Set([
  "tools/asset-compiler.test.mjs",
  "src/client/systems/input.ts",
  "src/client/systems/ui.ts",
  "src/client/systems/decision-summary.ts",
  "src/client/systems/first-play-hints.ts",
  "src/engine/utils/critical-health.ts",
  "src/engine/content/contextual-quotes.ts",
]);

interface JobRecord {
  status?: unknown;
  base?: unknown;
  tree?: unknown;
  source?: unknown;
  approval?: Partial<Approval> | null;
}

interface GitResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

function isCleanRelativePath(file: string): boolean {
  return (
    SAFE_REL_PATH.test(file) &&
    !file
      .split("/")
      .some((part) => part === "." || part === ".." || part === ".git")
  );
}

function isAllowlisted(file: string): boolean {
  if (SENSITIVE_PATH.test(file) || PACKAGE_FILE.test(file)) return false;
  if (ALLOWED_EXACT_FILES.has(file)) return true;
  if (/^docs\/(?!\.md$)[\w.-]+\.md$/.test(file)) return true;
  if (/^src\/([\w.-]+\/)*(?!\.test\.ts$)[\w.-]+\.test\.ts$/.test(file))
    return true;
  return false;
}

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

function runGit(
  cwd: string,
  args: string[],
  timeout = GIT_TIMEOUT_MS,
  extraEnv?: NodeJS.ProcessEnv,
): GitResult {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16_000_000,
    env: gitEnv(extraEnv),
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  };
}

function snapshotTree(cwd: string, indexFile: string): string | null {
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (existsSync(indexFile)) unlinkSync(indexFile);
    if (!runGit(cwd, ["read-tree", "HEAD"], GIT_TIMEOUT_MS, env).ok)
      return null;
    if (!runGit(cwd, ["add", "-A"], GIT_TIMEOUT_MS, env).ok) return null;
    const written = runGit(cwd, ["write-tree"], GIT_TIMEOUT_MS, env);
    const oid = written.stdout.trim();
    return written.ok && HEX_OID.test(oid) ? oid : null;
  } finally {
    try {
      if (existsSync(indexFile)) unlinkSync(indexFile);
    } catch {
      // Ignore best-effort temporary index cleanup failure.
    }
  }
}

function hasTrustedOrigin(cwd: string): boolean {
  const urls = runGit(cwd, ["config", "--get-all", "remote.origin.url"]);
  if (!urls.ok) return false;
  const list = urls.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (list.length !== 1 || list[0] !== TRUSTED_ORIGIN) return false;
  const pushUrls = runGit(cwd, [
    "config",
    "--get-all",
    "remote.origin.pushurl",
  ]);
  if (pushUrls.ok) {
    const pushList = pushUrls.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (pushList.some((url) => url !== TRUSTED_ORIGIN)) return false;
  }
  return true;
}

function remoteMainSha(cwd: string): string | null {
  const res = runGit(
    cwd,
    ["ls-remote", "--heads", "origin", "refs/heads/main"],
    30_000,
  );
  if (!res.ok) return null;
  const lines = res.stdout.trim().split("\n").filter(Boolean);
  if (lines.length !== 1) return null;
  const match = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/main$/.exec(
    lines[0],
  );
  return match ? match[1] : null;
}

function hasInProgressOperation(cwd: string): boolean {
  for (const marker of [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "rebase-merge",
    "rebase-apply",
  ]) {
    const pathRes = runGit(cwd, ["rev-parse", "--git-path", marker]);
    if (!pathRes.ok) return true;
    if (existsSync(resolve(cwd, pathRes.stdout.trim()))) return true;
  }
  return false;
}

function saveReport(jobDir: string, outcome: string): void {
  try {
    if (
      !existsSync(jobDir) ||
      !statSync(jobDir).isDirectory() ||
      !existsSync(join(jobDir, "job.json"))
    )
      return;
    const reportPath = join(jobDir, "report.md");
    if (existsSync(reportPath)) {
      const existing = readFileSync(reportPath, "utf8");
      const base = existing
        .replace(/\n*## Integration\n[\s\S]*$/, "")
        .trimEnd();
      writeFileSync(reportPath, `${base}\n\n## Integration\n\n${outcome}\n`);
    } else {
      writeFileSync(reportPath, `# Integration\n\n${outcome}\n`);
    }
  } catch {
    // Never throw to caller.
  }
}

function cleanupWorktree(
  source: string,
  worktree: string,
  tempRoot: string,
): void {
  try {
    if (existsSync(worktree)) {
      runGit(source, ["worktree", "remove", "--force", worktree]);
    }
  } catch {
    // Continue to directory cleanup.
  }
  try {
    if (existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of the temporary directory only.
  }
}

export function integrate(dir: string): string {
  if (typeof dir !== "string" || !dir.trim()) {
    return "Review hold: invalid job directory.";
  }
  let jobDir = "";
  const finish = (message: string): string => {
    if (jobDir) saveReport(jobDir, message);
    return message;
  };
  try {
    jobDir = resolve(dir);
    const id = basename(jobDir);
    const jobFile = join(jobDir, "job.json");
    const workDir = join(jobDir, "work");
    if (!existsSync(jobDir) || !statSync(jobDir).isDirectory()) {
      return "Review hold: job directory does not exist.";
    }
    if (!existsSync(jobFile)) {
      return "Review hold: missing job.json.";
    }
    if (!JOB_ID.test(id)) {
      return "Review hold: invalid job identifier.";
    }
    if (!existsSync(join(workDir, ".git"))) {
      return finish("Review hold: missing checked job clone.");
    }

    let job: JobRecord;
    try {
      const parsed: unknown = JSON.parse(readFileSync(jobFile, "utf8"));
      if (!parsed || typeof parsed !== "object") {
        return finish("Review hold: invalid job.json payload.");
      }
      job = parsed as JobRecord;
    } catch {
      return finish("Review hold: malformed job.json.");
    }

    if (job.status !== "ready-for-inspection") {
      return finish(
        `Review hold: job status is ${String(job.status)}, expected ready-for-inspection.`,
      );
    }
    if (
      typeof job.base !== "string" ||
      !HEX_OID.test(job.base) ||
      typeof job.tree !== "string" ||
      !HEX_OID.test(job.tree)
    ) {
      return finish("Review hold: job base or checked tree hash is missing.");
    }

    const approvalPaths = job.approval?.paths;
    if (!Array.isArray(approvalPaths) || approvalPaths.length === 0) {
      return finish("Review hold: job approval must specify exact files.");
    }
    const approvedSet = new Set<string>();
    for (const entry of approvalPaths) {
      if (typeof entry !== "string" || !entry) {
        return finish("Review hold: invalid path entry in job approval.");
      }
      if (GLOB_CHARS.test(entry)) {
        return finish(
          `Review hold: glob patterns are not allowed in approval (${entry}).`,
        );
      }
      if (!isCleanRelativePath(entry)) {
        return finish(
          `Review hold: unsafe relative path in approval (${entry}).`,
        );
      }
      if (SENSITIVE_PATH.test(entry)) {
        return finish(
          `Review hold: sensitive path is not eligible for auto-integration (${entry}).`,
        );
      }
      if (PACKAGE_FILE.test(entry)) {
        return finish(`Review hold: package file is not allowed (${entry}).`);
      }
      approvedSet.add(entry);
    }

    const trustedSource = resolve(import.meta.dirname, "../dark-war");
    if (
      !existsSync(trustedSource) ||
      lstatSync(trustedSource).isSymbolicLink() ||
      !existsSync(join(trustedSource, ".git"))
    ) {
      return finish(
        "Review hold: trusted sibling ../dark-war repository is unavailable.",
      );
    }
    if (typeof job.source !== "string" || !job.source.trim()) {
      return finish("Review hold: job source path is missing.");
    }
    const jobSource = resolve(job.source);
    if (
      !existsSync(jobSource) ||
      lstatSync(jobSource).isSymbolicLink() ||
      realpathSync(jobSource) !== realpathSync(trustedSource)
    ) {
      return finish(
        "Review hold: job source does not match trusted sibling ../dark-war.",
      );
    }
    if (!hasTrustedOrigin(trustedSource)) {
      return finish(`Review hold: source origin must be ${TRUSTED_ORIGIN}.`);
    }

    const workHead = runGit(workDir, ["rev-parse", "HEAD"]);
    const baseTree = runGit(workDir, [
      "rev-parse",
      "--verify",
      `${job.base}^{tree}`,
    ]);
    const checkedTree = runGit(workDir, [
      "rev-parse",
      "--verify",
      `${job.tree}^{tree}`,
    ]);
    if (
      !workHead.ok ||
      workHead.stdout.trim() !== job.base ||
      !baseTree.ok ||
      !checkedTree.ok ||
      checkedTree.stdout.trim() !== job.tree
    ) {
      return finish("Review hold: checked clone HEAD or tree is invalid.");
    }
    if (baseTree.stdout.trim() === job.tree) {
      return finish("Review hold: checked tree has no changes from base.");
    }
    const workIndex = join(
      jobDir,
      `index-integrate-${process.pid}-${Date.now()}`,
    );
    if (snapshotTree(workDir, workIndex) !== job.tree) {
      return finish("Review hold: checked clone changed since verification.");
    }

    const renameDiff = runGit(workDir, [
      "diff",
      "--raw",
      "--no-abbrev",
      "-M",
      "--no-ext-diff",
      "-z",
      job.base,
      job.tree,
    ]);
    if (!renameDiff.ok) {
      return finish("Review hold: unable to inspect job diff for renames.");
    }
    const renameParts = renameDiff.stdout ? renameDiff.stdout.split("\0") : [];
    if (renameParts.at(-1) === "") renameParts.pop();
    for (let i = 0; i < renameParts.length; ) {
      const meta = renameParts[i++];
      const match =
        /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(
          meta ?? "",
        );
      if (!match) {
        return finish("Review hold: unrecognized diff metadata.");
      }
      const status = match[5];
      const firstPath = renameParts[i++] ?? "";
      if (status.startsWith("R")) {
        const secondPath = renameParts[i++] ?? "";
        return finish(
          `Review hold: file renames are not allowed (${firstPath} -> ${secondPath}).`,
        );
      }
      if (status.startsWith("C")) {
        i++;
      }
    }

    const rawDiff = runGit(workDir, [
      "diff",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      job.base,
      job.tree,
    ]);
    if (!rawDiff.ok) {
      return finish("Review hold: unable to read verified tree diff.");
    }
    const rawParts = rawDiff.stdout ? rawDiff.stdout.split("\0") : [];
    if (rawParts.at(-1) === "") rawParts.pop();
    if (rawParts.length === 0) {
      return finish("Review hold: verified diff is empty.");
    }

    const jobFiles: string[] = [];
    for (let i = 0; i < rawParts.length; ) {
      const meta = rawParts[i++];
      const file = rawParts[i++];
      const match =
        /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z]\d*)$/.exec(
          meta ?? "",
        );
      if (!match || typeof file !== "string" || !file) {
        return finish("Review hold: malformed tree diff entry.");
      }
      const [, oldMode, newMode, , newSha, status] = match;
      if (GLOB_CHARS.test(file)) {
        return finish(`Review hold: glob characters in file path (${file}).`);
      }
      if (!isCleanRelativePath(file)) {
        return finish(`Review hold: unsafe file path in diff (${file}).`);
      }
      if (oldMode === "120000" || newMode === "120000") {
        return finish(`Review hold: symlinks are not allowed (${file}).`);
      }
      if (oldMode === "160000" || newMode === "160000") {
        return finish(`Review hold: gitlinks are not allowed (${file}).`);
      }
      if (status === "D") {
        return finish(`Review hold: file deletions are not allowed (${file}).`);
      }
      if (status === "T") {
        return finish(
          `Review hold: file type or mode changes are not allowed (${file}).`,
        );
      }
      if (status !== "A" && status !== "M") {
        return finish(
          `Review hold: unsupported change status ${status} (${file}).`,
        );
      }
      if (status === "M" && oldMode !== newMode) {
        return finish(
          `Review hold: file mode changes are not allowed (${file}).`,
        );
      }
      if (newMode !== "100644") {
        return finish(
          `Review hold: non-standard file mode ${newMode} is not allowed (${file}).`,
        );
      }
      if (SENSITIVE_PATH.test(file)) {
        return finish(`Review hold: sensitive path changed (${file}).`);
      }
      if (PACKAGE_FILE.test(file)) {
        return finish(`Review hold: package file changed (${file}).`);
      }
      if (!approvedSet.has(file)) {
        return finish(
          `Review hold: changed file is outside exact approval (${file}).`,
        );
      }
      if (!isAllowlisted(file)) {
        return finish(
          `Review hold: file is outside the low-risk integration allowlist (${file}).`,
        );
      }
      const blob = execFileSync("git", ["cat-file", "blob", newSha], {
        cwd: workDir,
        maxBuffer: 16_000_000,
        env: gitEnv(),
      });
      if (blob.includes(0)) {
        return finish(`Review hold: binary content is not allowed (${file}).`);
      }
      jobFiles.push(file);
    }

    const numstat = runGit(workDir, [
      "diff",
      "--numstat",
      "--no-renames",
      "--no-ext-diff",
      "-z",
      job.base,
      job.tree,
    ]);
    if (!numstat.ok) {
      return finish("Review hold: unable to compute diff line counts.");
    }
    const statEntries = numstat.stdout.split("\0").filter(Boolean);
    if (statEntries.length !== jobFiles.length) {
      return finish("Review hold: inconsistent diff statistics.");
    }
    let changedLines = 0;
    for (const entry of statEntries) {
      const [addedRaw, deletedRaw, statPath] = entry.split("\t");
      if (addedRaw === "-" || deletedRaw === "-") {
        return finish(
          `Review hold: binary diff is not allowed (${statPath ?? "unknown"}).`,
        );
      }
      const added = Number(addedRaw);
      const deleted = Number(deletedRaw);
      if (
        !Number.isSafeInteger(added) ||
        !Number.isSafeInteger(deleted) ||
        added < 0 ||
        deleted < 0
      ) {
        return finish("Review hold: invalid diff line count.");
      }
      changedLines += added + deleted;
    }
    if (changedLines === 0) {
      return finish("Review hold: diff contains zero changed lines.");
    }
    if (changedLines > MAX_CHANGED_LINES) {
      return finish(
        `Review hold: diff has ${changedLines} changed lines (limit ${MAX_CHANGED_LINES}).`,
      );
    }

    const patch = execFileSync(
      "git",
      ["diff", "--binary", "--no-renames", "--no-ext-diff", job.base, job.tree],
      { cwd: workDir, maxBuffer: 16_000_000, env: gitEnv() },
    );
    if (
      patch.length === 0 ||
      patch.includes("GIT binary patch") ||
      patch.includes("Binary files ")
    ) {
      return finish("Review hold: binary or empty patch cannot be integrated.");
    }

    const sourceBranch = runGit(trustedSource, ["symbolic-ref", "-q", "HEAD"]);
    if (!sourceBranch.ok || sourceBranch.stdout.trim() !== "refs/heads/main") {
      return finish(
        "Review hold: source repository must be checked out on main.",
      );
    }
    if (hasInProgressOperation(trustedSource)) {
      return finish(
        "Review hold: source repository has an in-progress git operation.",
      );
    }
    const sourceStatus = runGit(trustedSource, [
      "status",
      "--porcelain",
      "-unormal",
    ]);
    if (!sourceStatus.ok || sourceStatus.stdout.trim() !== "") {
      return finish(
        "Review hold: source repository has uncommitted or untracked changes.",
      );
    }
    const mainCommitRes = runGit(trustedSource, [
      "rev-parse",
      "--verify",
      "refs/heads/main^{commit}",
    ]);
    const expectedMain = mainCommitRes.stdout.trim();
    if (!mainCommitRes.ok || !HEX_OID.test(expectedMain)) {
      return finish("Review hold: unable to resolve source main commit.");
    }
    const trackingMainRes = runGit(trustedSource, [
      "rev-parse",
      "--verify",
      "refs/remotes/origin/main^{commit}",
    ]);
    if (!trackingMainRes.ok || trackingMainRes.stdout.trim() !== expectedMain) {
      return finish("Review hold: local main does not equal origin/main.");
    }
    const liveRemoteMain = remoteMainSha(trustedSource);
    if (!liveRemoteMain || liveRemoteMain !== expectedMain) {
      return finish("Review hold: remote origin/main differs from local main.");
    }
    const baseInSource = runGit(trustedSource, [
      "rev-parse",
      "--verify",
      `${job.base}^{commit}`,
    ]);
    if (!baseInSource.ok || baseInSource.stdout.trim() !== job.base) {
      return finish("Review hold: job base commit is not present in source.");
    }
    if (
      !runGit(trustedSource, [
        "merge-base",
        "--is-ancestor",
        job.base,
        expectedMain,
      ]).ok
    ) {
      return finish("Review hold: job base is not an ancestor of main.");
    }

    const tempRoot = mkdtempSync(join(tmpdir(), "dark-factory-integrate-"));
    const tempWorktree = join(tempRoot, "worktree");
    const tempIndex = join(tempRoot, "temp-index");
    let cleaned = false;
    const cleanTemp = (): void => {
      if (cleaned) return;
      cleaned = true;
      cleanupWorktree(trustedSource, tempWorktree, tempRoot);
    };

    try {
      const addedWorktree = runGit(trustedSource, [
        "worktree",
        "add",
        "--quiet",
        "--detach",
        tempWorktree,
        expectedMain,
      ]);
      if (!addedWorktree.ok) {
        return finish("Review hold: unable to create temporary git worktree.");
      }

      const sinceBase = runGit(tempWorktree, [
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "-z",
        job.base,
        "HEAD",
      ]);
      if (!sinceBase.ok) {
        return finish(
          "Review hold: unable to check changes on main since base.",
        );
      }
      const mainChanged = new Set(sinceBase.stdout.split("\0").filter(Boolean));
      const overlapping = jobFiles.filter((file) => mainChanged.has(file));
      if (overlapping.length > 0) {
        return finish(
          `Review hold: file overlap with changes since base (${overlapping.join(", ")}).`,
        );
      }

      const applied = spawnSync("git", ["apply", "--index"], {
        cwd: tempWorktree,
        input: patch,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        env: gitEnv(),
      });
      if (applied.status !== 0 || applied.error) {
        return finish(
          "Review hold: verified patch failed to apply cleanly to main.",
        );
      }

      const stagedRes = runGit(tempWorktree, [
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "-z",
      ]);
      const unstagedRes = runGit(tempWorktree, ["diff", "--name-only", "-z"]);
      const stagedFiles = stagedRes.stdout.split("\0").filter(Boolean).sort();
      const expectedFiles = [...jobFiles].sort();
      if (
        !stagedRes.ok ||
        !unstagedRes.ok ||
        unstagedRes.stdout !== "" ||
        stagedFiles.length !== expectedFiles.length ||
        stagedFiles.some((file, idx) => file !== expectedFiles[idx])
      ) {
        return finish(
          "Review hold: staged worktree files did not match verified diff.",
        );
      }

      const candidateTreeRes = runGit(tempWorktree, ["write-tree"]);
      const candidateTree = candidateTreeRes.stdout.trim();
      if (
        !candidateTreeRes.ok ||
        !HEX_OID.test(candidateTree) ||
        snapshotTree(tempWorktree, tempIndex) !== candidateTree
      ) {
        return finish(
          "Review hold: candidate tree state invalid after staging.",
        );
      }

      const reuseChecks =
        expectedMain === job.base && candidateTree === job.tree;
      const needsHookInstall =
        reuseChecks && existsSync(join(tempWorktree, ".githooks/pre-commit"));
      const steps: [string, ...string[]][] = !reuseChecks
        ? [
            ["npm", "ci"],
            ["npm", "run", "type-check"],
            ["npm", "test"],
            ["npm", "run", "build:ts"],
            ["npm", "run", "build:web"],
          ]
        : needsHookInstall
          ? [["npm", "ci"]]
          : [];
      if (steps.length > 0) {
        const logPath = join(jobDir, "integration.log");
        const fd = openSync(logPath, "w");
        try {
          for (const parts of steps) {
            const start = Date.now();
            const stepRes = spawnSync(parts[0], parts.slice(1), {
              cwd: tempWorktree,
              stdio: ["ignore", fd, fd],
              timeout: STEP_TIMEOUT_MS,
              env: gitEnv(),
            });
            writeFileSync(
              fd,
              JSON.stringify({
                parts,
                ms: Date.now() - start,
                status: stepRes.status,
                ...(stepRes.signal ? { signal: stepRes.signal } : {}),
                ...(stepRes.error ? { error: stepRes.error.message } : {}),
              }) + "\n",
            );
            if (stepRes.status !== 0 || stepRes.error) {
              return finish(
                `Review hold: integration check failed at ${parts.join(" ")} (see integration.log).`,
              );
            }
          }
        } finally {
          closeSync(fd);
        }

        const indexAfter = runGit(tempWorktree, ["write-tree"]);
        const headAfter = runGit(tempWorktree, ["rev-parse", "HEAD"]);
        const unstagedAfter = runGit(tempWorktree, [
          "diff",
          "--name-only",
          "-z",
        ]);
        if (
          !indexAfter.ok ||
          indexAfter.stdout.trim() !== candidateTree ||
          !headAfter.ok ||
          headAfter.stdout.trim() !== expectedMain ||
          !unstagedAfter.ok ||
          unstagedAfter.stdout !== "" ||
          snapshotTree(tempWorktree, tempIndex) !== candidateTree
        ) {
          return finish(
            "Review hold: index or working tree changed during integration checks.",
          );
        }
      }

      const message = `feat(factory): integrate ${id}`;
      if (message !== message.toLowerCase() || message.length >= 150) {
        return finish("Review hold: commit message failed policy validation.");
      }
      const userName = runGit(tempWorktree, [
        "config",
        "--get",
        "user.name",
      ]).stdout.trim();
      const userEmail = runGit(tempWorktree, [
        "config",
        "--get",
        "user.email",
      ]).stdout.trim();
      const identity = [
        ...(userName ? [] : ["-c", "user.name=dark-factory"]),
        ...(userEmail ? [] : ["-c", "user.email=dark-factory@localhost"]),
      ];
      const committed = runGit(tempWorktree, [
        ...identity,
        "commit",
        "--quiet",
        "--no-gpg-sign",
        "-m",
        message,
      ]);
      if (!committed.ok) {
        return finish("Review hold: failed to create integration commit.");
      }

      const commitRes = runGit(tempWorktree, [
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]);
      const commit = commitRes.stdout.trim();
      const commitTreeRes = runGit(tempWorktree, [
        "rev-parse",
        "--verify",
        `${commit}^{tree}`,
      ]);
      const parentsRes = runGit(tempWorktree, [
        "rev-list",
        "--parents",
        "-n",
        "1",
        commit,
      ]);
      const revTokens = parentsRes.stdout.trim().split(" ");
      if (
        !commitRes.ok ||
        !HEX_OID.test(commit) ||
        !commitTreeRes.ok ||
        commitTreeRes.stdout.trim() !== candidateTree ||
        !parentsRes.ok ||
        revTokens.length !== 2 ||
        revTokens[0] !== commit ||
        revTokens[1] !== expectedMain ||
        snapshotTree(tempWorktree, tempIndex) !== candidateTree
      ) {
        return finish(
          "Review hold: commit tree or parent did not match verified state.",
        );
      }

      const branchBeforePush = runGit(trustedSource, [
        "symbolic-ref",
        "-q",
        "HEAD",
      ]);
      const localBeforePush = runGit(trustedSource, [
        "rev-parse",
        "--verify",
        "refs/heads/main^{commit}",
      ]);
      const trackingBeforePush = runGit(trustedSource, [
        "rev-parse",
        "--verify",
        "refs/remotes/origin/main^{commit}",
      ]);
      const remoteBeforePush = remoteMainSha(tempWorktree);
      if (
        !hasTrustedOrigin(trustedSource) ||
        !branchBeforePush.ok ||
        branchBeforePush.stdout.trim() !== "refs/heads/main" ||
        !localBeforePush.ok ||
        localBeforePush.stdout.trim() !== expectedMain ||
        !trackingBeforePush.ok ||
        trackingBeforePush.stdout.trim() !== expectedMain ||
        remoteBeforePush !== expectedMain
      ) {
        return finish("Review hold: local or origin main moved before push.");
      }

      if (existsSync(join(jobDir, "auto.json")))
        writeFileSync(
          join(jobDir, "integration-intent.json"),
          JSON.stringify({ commit, base: expectedMain }),
          { flag: "wx", mode: 0o600 },
        );
      const pushed = runGit(tempWorktree, [
        "push",
        "origin",
        "HEAD:refs/heads/main",
      ]);
      if (!pushed.ok) {
        return finish("Review hold: push to origin/main failed.");
      }

      cleanTemp();

      let fastForwarded = false;
      const branchAfterPush = runGit(trustedSource, [
        "symbolic-ref",
        "-q",
        "HEAD",
      ]);
      const localAfterPush = runGit(trustedSource, [
        "rev-parse",
        "--verify",
        "refs/heads/main^{commit}",
      ]);
      const statusAfterPush = runGit(trustedSource, [
        "status",
        "--porcelain",
        "-unormal",
      ]);
      if (
        !hasInProgressOperation(trustedSource) &&
        branchAfterPush.ok &&
        branchAfterPush.stdout.trim() === "refs/heads/main" &&
        localAfterPush.ok &&
        localAfterPush.stdout.trim() === expectedMain &&
        statusAfterPush.ok &&
        statusAfterPush.stdout.trim() === ""
      ) {
        fastForwarded = runGit(trustedSource, [
          "merge",
          "--quiet",
          "--ff-only",
          commit,
        ]).ok;
      }

      try {
        if (!existsSync(join(jobDir, "auto.json")))
          record(jobDir, { applied: true, commit });
      } catch {
        // Never throw after a completed push.
      }

      const mode = reuseChecks ? "reused checks" : "reran checks";
      const localNote = fastForwarded
        ? "fast-forwarded local main"
        : "local fast-forward skipped";
      return finish(`Integrated ${id} (${commit}, ${mode}, ${localNote}).`);
    } finally {
      cleanTemp();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return finish(`Review hold: unexpected integration error (${detail}).`);
  }
}
