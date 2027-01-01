/** Read-only issue triage and explicit, independent review of local approvals. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agent, isProvider, type Provider } from "./agents.mts";
import { acquire, writeJson } from "./lock.mts";
import {
  isValidScopePattern,
  matchesApprovedScope,
  type Approval,
} from "./queue.mts";
import { digest } from "./schedule.mts";

export const REPO = "kylirh/dark-war";
export const OWNER = "kylirh";
export const ORIGIN = "https://github.com/" + REPO;
export const ISSUE_PREFIX = ORIGIN + "/issues/";
export const ACTIVE_STATUSES = ["queued", "scheduled", "running", "checking"];
export const VALID_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HEX_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface Issue {
  number: number;
  title: string;
  url: string;
  body: string;
  labels: { name: string }[];
  createdAt: string;
  updatedAt: string;
  state: string;
}

export interface LiveIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: { name: string }[];
  state: string;
  author: { login: string };
}

export interface Job {
  source: string;
  goal: string;
  base: string;
  issue?: string;
  status: string;
  approval?: Approval;
  designReview?: {
    token: string;
    digest?: string;
    planner?: Provider;
    reviewer?: Provider;
    proposalHash?: string;
    issueFingerprint?: string;
  };
}

export function fetchLiveIssue(number: number): LiveIssue {
  if (!Number.isSafeInteger(number) || number < 1)
    throw Error("Invalid issue number.");
  const raw = execFileSync(
    "gh",
    [
      "issue",
      "view",
      String(number),
      "-R",
      REPO,
      "--json",
      "number,url,title,body,labels,state,author",
    ],
    {
      encoding: "utf8",
      timeout: 30000,
      killSignal: "SIGKILL",
      maxBuffer: 8_000_000,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("Invalid live issue.");
  const item = data as Record<string, unknown>;
  const author = item.author as Record<string, unknown> | null | undefined;
  const labels = item.labels;
  if (
    item.number !== number ||
    item.url !== ISSUE_PREFIX + number ||
    typeof item.title !== "string" ||
    !item.title.trim() ||
    typeof item.body !== "string" ||
    (item.state !== "OPEN" && item.state !== "CLOSED") ||
    !Array.isArray(labels) ||
    !labels.every(
      (l) =>
        Boolean(l) &&
        typeof l === "object" &&
        typeof (l as { name?: unknown }).name === "string",
    ) ||
    !author ||
    typeof author !== "object" ||
    typeof author.login !== "string" ||
    !author.login.trim()
  )
    throw Error("Invalid live issue fields.");
  return {
    number,
    url: item.url,
    title: item.title,
    body: item.body,
    labels: (labels as { name: string }[]).map((l) => ({ name: l.name })),
    state: item.state,
    author: { login: author.login },
  };
}

export function issueFingerprint(issue: LiveIssue): string {
  const labels = issue.labels
    .map((l) => l.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(
      JSON.stringify({
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: issue.state,
        author: issue.author.login,
        labels,
      }),
      "utf8",
    )
    .digest("hex");
}

function read(file: string): string {
  return readFileSync(file, "utf8");
}

function listIssues(): Issue[] {
  const data: unknown = JSON.parse(
    execFileSync(
      "gh",
      [
        "issue",
        "list",
        "-R",
        REPO,
        "--state",
        "open",
        "--limit",
        "501",
        "--json",
        "number,title,url,state,labels,createdAt,updatedAt,body",
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        killSignal: "SIGKILL",
        maxBuffer: 40_000_000,
        env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
  if (!Array.isArray(data) || data.length > 500)
    throw Error("Invalid or truncated issue list.");
  const unique = new Map<string, Issue>();
  for (const item of data) {
    if (
      !item ||
      !Number.isSafeInteger(item.number) ||
      item.number < 1 ||
      item.url !== ISSUE_PREFIX + item.number ||
      item.state !== "OPEN" ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      typeof item.body !== "string" ||
      !Array.isArray(item.labels) ||
      !item.labels.every(
        (l: { name: string }) => typeof l?.name === "string",
      ) ||
      ![item.createdAt, item.updatedAt].every(
        (d) => typeof d === "string" && Number.isFinite(Date.parse(d)),
      )
    )
      throw Error("Invalid open issue.");
    const previous = unique.get(item.url);
    if (previous && digest(previous) !== digest(item))
      throw Error("Inconsistent duplicate issue.");
    unique.set(item.url, item);
  }
  return [...unique.values()];
}

export function records(root: string) {
  if (!existsSync(root)) return [];
  const history = join(root, "history.jsonl");
  const applied = new Set(
    existsSync(history)
      ? read(history)
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .filter((event) => event.applied)
          .map((event) => event.id)
      : [],
  );
  return readdirSync(root).flatMap((id) => {
    const dir = join(root, id);
    const file = join(dir, "job.json");
    if (!existsSync(file)) return [];
    const job: Job = JSON.parse(read(file));
    if (
      !VALID_ID.test(id) ||
      typeof job.status !== "string" ||
      !job.status ||
      (ACTIVE_STATUSES.includes(job.status) &&
        (!Array.isArray(job.approval?.paths) ||
          !job.approval.paths.length ||
          !job.approval.paths.every(isValidScopePattern) ||
          !Number.isSafeInteger(job.approval.queued)))
    )
      throw Error("Invalid job " + id);
    const attempted =
      applied.has(id) ||
      existsSync(join(dir, "calls.jsonl")) ||
      !["prepared", "queued", "parked", "scheduled"].includes(job.status);
    return [{ id, dir, file, job, attempted }];
  });
}

export function isBlockedOrBroadIssue(
  title: string,
  body: string,
  labels: { name: string }[],
): string {
  const tags = labels.map((l) => l.name).join(" ");
  const summary = title + " " + tags;
  const text = summary + "\n" + body;
  const broad =
    /\b(epic|roadmap|overhaul|redesign|rewrite|refactor|migration|multiple|large|umbrella|project)\b/i.test(
      summary,
    ) || (body.match(/^\s*[-*] \[ \]/gm)?.length ?? 0) > 2;
  if (
    /\b(blocked|blocker|waiting|depends?|dependenc(?:y|ies)|prerequisites?|needs? discussion|on hold|wontfix|duplicate)\b/i.test(
      tags,
    ) ||
    /\b(blocked by|depends? on|waiting (?:for|on)|duplicate of|requires? #\d+|on hold)\b/i.test(
      text,
    ) ||
    /^(?:#+\s*)?(?:blocked|dependencies|prerequisites?)\s*[:\n]\s*(?!none\b|n\/a\b)\S/im.test(
      text,
    )
  )
    return "Blocked or dependent";
  if (
    /\b(play[ -]?test(?:s|ing)?|manual testing|human verification)\b/i.test(
      text,
    )
  )
    return "Playtest or manual verification";
  if (broad) return "Broad scope";
  return "";
}

function triage(issue: Issue, jobs: ReturnType<typeof records>, now: number) {
  const { number, url, title, body, labels } = issue;
  const tags = labels.map((l) => l.name).join(" ");
  const summary = title + " " + tags;
  const related = jobs.filter(({ job }) => job.issue === url);
  const small =
    /\b(small|tiny|quick|good first issue|docs?|documentation|typo|tests?|regression|fix|bug)\b/i.test(
      summary,
    );
  const stalled = now - Date.parse(issue.updatedAt) > 90 * 86400000;
  const priority = /\b(p0|critical|urgent)\b/i.test(summary)
    ? 0
    : /\b(p1|high)\b/i.test(summary)
      ? 1
      : /\b(p3|low)\b/i.test(summary)
        ? 3
        : 2;
  let reason = "";
  if (related.some((j) => j.attempted))
    reason = "Previously attempted or applied";
  else if (related.some(({ job }) => ACTIVE_STATUSES.includes(job.status)))
    reason = "Active job";
  else if (related.filter(({ job }) => job.status === "parked").length > 1)
    reason = "Duplicate parked jobs";
  else reason = isBlockedOrBroadIssue(title, body, labels);
  if (!reason && stalled) reason = "Stalled for over 90 days";
  const broad = reason === "Broad scope";
  const milestones: string[] = [];
  if (reason.startsWith("Previously"))
    milestones.push(
      "Compare the applied or attempted slice with the remaining acceptance criteria.",
    );
  if (stalled)
    milestones.push(
      "Reproduce one outstanding case on main and record the expected result.",
    );
  if (broad) {
    const first = body.match(/^\s*[-*] \[ \]\s+(.+)/m)?.[1]?.trim();
    // Display only. A GitHub checklist never supplies an approved work order.
    milestones.push(
      first
        ? "First unchecked criterion · " + first.slice(0, 190)
        : "Choose one affected behavior and defer the remaining cases.",
    );
  }
  if (milestones.length)
    milestones.push(
      "Scope one file change and a neighboring regression check.",
    );
  return {
    priority,
    small,
    age: Date.parse(issue.createdAt),
    held: Boolean(reason),
    item: {
      number,
      title: title.slice(0, 256),
      url,
      reason: reason || (small ? "Small change" : "Open for scoping"),
      milestones,
    },
  };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["--no-optional-locks", ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15000,
    killSignal: "SIGKILL",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export function clean(dir: string, base: string): boolean {
  return (
    realpathSync(dir) === dir &&
    git(dir, "rev-parse", "--show-toplevel") === dir &&
    git(dir, "rev-parse", "HEAD") === base &&
    !git(
      dir,
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    )
  );
}

export function designSnapshot(
  dir: string,
  job: Job,
  reviewer: Provider,
  id = basename(dir),
  sibling = resolve(dir, "../../../dark-war"),
  continuation = false,
): string {
  const { source, goal, base, issue, approval: a } = job;
  const hasProvenance =
    a?.issueFingerprint !== undefined ||
    a?.proposalHash !== undefined ||
    a?.designPlanner !== undefined ||
    a?.refinementDate !== undefined;
  if (
    source !== sibling ||
    !issue?.startsWith(ISSUE_PREFIX) ||
    !/^[1-9]\d*$/.test(issue.slice(ISSUE_PREFIX.length)) ||
    !goal?.trim() ||
    !HEX_SHA.test(base) ||
    !a ||
    !a.brief?.trim() ||
    !readFileSync(join(dir, "brief.md")).equals(Buffer.from(a.brief)) ||
    !Number.isSafeInteger(a.queued) ||
    a.queued < 1 ||
    !Array.isArray(a.paths) ||
    !a.paths.length ||
    a.paths.some(
      (p) =>
        typeof p !== "string" || p.includes("*") || !isValidScopePattern(p),
    ) ||
    a.fix !== false ||
    a.review !== false ||
    a.reviewer !== undefined ||
    (a.strategy !== undefined &&
      !["economy", "balanced", "quality"].includes(a.strategy)) ||
    (a.model !== undefined && !/^[a-z0-9][a-z0-9.-]*$/i.test(a.model)) ||
    (a.screenshot !== undefined && typeof a.screenshot !== "boolean") ||
    (a.builder !== "auto" && !isProvider(a.builder)) ||
    a.builder === reviewer ||
    !isProvider(reviewer) ||
    a.designReviewer !== reviewer ||
    (hasProvenance &&
      (!a.issueFingerprint ||
        !SHA256_HEX.test(a.issueFingerprint) ||
        !a.proposalHash ||
        !SHA256_HEX.test(a.proposalHash) ||
        !a.designPlanner ||
        !isProvider(a.designPlanner) ||
        a.designPlanner === reviewer ||
        !a.refinementDate ||
        !ISO_DATE.test(a.refinementDate))) ||
    (!continuation && existsSync(join(dir, "calls.jsonl")))
  )
    throw Error(
      "Expected a fresh exact-path Dark War approval with an independent reviewer.",
    );
  const { queued, ...scope } = a;
  return digest({ id, source, issue, goal, base, approval: scope });
}

export function trustedSource(source: string): boolean {
  const url = git(source, "config", "--get-all", "remote.origin.url");
  return (
    (url === ORIGIN || url === ORIGIN + ".git") &&
    git(source, "remote", "get-url", "origin") === url
  );
}

function verifyPublishedHead(source: string, expectedBase?: string): string {
  if (!existsSync(source) || realpathSync(source) !== source)
    throw Error("Stale or dirty checkout.");
  if (!trustedSource(source)) throw Error("Stale or dirty checkout.");
  const head = git(source, "rev-parse", "HEAD");
  if (
    !HEX_SHA.test(head) ||
    (expectedBase !== undefined && head !== expectedBase) ||
    git(source, "rev-parse", "--show-toplevel") !== source ||
    git(source, "symbolic-ref", "HEAD") !== "refs/heads/main" ||
    git(source, "rev-parse", "refs/remotes/origin/main") !== head ||
    git(source, "ls-remote", "--heads", "origin", "refs/heads/main") !==
      head + "\trefs/heads/main"
  )
    throw Error("Stale or dirty checkout.");
  return head;
}

export function verifyTrustedMain(
  source: string,
  expectedBase?: string,
): string {
  const head = verifyPublishedHead(source, expectedBase);
  if (!clean(source, head)) throw Error("Stale or dirty checkout.");
  return head;
}

/** Explicit queue builds run in a clean, remote-free clone of the published commit.
 * Only integration, refill and unattended selection need an idle source working tree. */
export function verifyQueuedBuild(dir: string, job: Job): void {
  verifyDesign(dir, job);
  verifyPublishedHead(job.source, job.base);
  const work = join(dir, "work");
  if (
    !clean(work, job.base) ||
    !lstatSync(join(work, ".git")).isDirectory() ||
    git(work, "rev-parse", "--absolute-git-dir") !== join(work, ".git") ||
    git(work, "symbolic-ref", "HEAD") !==
      "refs/heads/factory/" + basename(dir) ||
    git(work, "remote") ||
    existsSync(join(work, ".git", "objects", "info", "alternates"))
  )
    throw Error("Expected a clean, isolated job clone at the approved base.");
}

export function verifyReviewed(
  dir: string,
  job: Job,
  loadIssue: (number: number) => LiveIssue = fetchLiveIssue,
  continuation = false,
): void {
  verifyDesign(dir, job, loadIssue, continuation);
  verifyTrustedMain(job.source, job.base);
  if (!continuation && !clean(join(dir, "work"), job.base))
    throw Error("Stale or dirty checkout.");
}

function verifyDesign(
  dir: string,
  job: Job,
  loadIssue: (number: number) => LiveIssue = fetchLiveIssue,
  continuation = false,
): void {
  const reviewer = job.approval?.designReviewer;
  if (
    !reviewer ||
    !job.designReview?.digest ||
    job.designReview.digest !==
      designSnapshot(dir, job, reviewer, undefined, undefined, continuation)
  )
    throw Error("Missing or changed design approval.");

  const a = job.approval!;
  if (
    a.issueFingerprint !== undefined ||
    job.designReview.issueFingerprint !== undefined ||
    job.designReview.proposalHash !== undefined ||
    job.designReview.planner !== undefined
  ) {
    if (
      !a.issueFingerprint ||
      job.designReview.issueFingerprint !== a.issueFingerprint ||
      job.designReview.proposalHash !== a.proposalHash ||
      job.designReview.planner !== a.designPlanner ||
      job.designReview.reviewer !== reviewer
    )
      throw Error("Missing or changed design approval.");
    const number = Number(job.issue!.slice(ISSUE_PREFIX.length));
    const live = loadIssue(number);
    if (
      live.state !== "OPEN" ||
      live.author.login.toLowerCase() !== OWNER ||
      issueFingerprint(live) !== a.issueFingerprint
    )
      throw Error("Stale or changed issue revision.");
  }
}

export async function park(
  root: string,
  id: string,
  reviewer: Provider,
  review = agent,
): Promise<void> {
  if (!VALID_ID.test(id) || !isProvider(reviewer))
    throw Error("Expected an ID and reviewer.");
  const dir = join(root, id);
  const file = join(dir, "job.json");
  const token = randomUUID();
  let hash: string;
  let brief: string;
  let evidence: string;
  const release = acquire(root);
  try {
    const job: Job = JSON.parse(read(file));
    const a = job.approval;
    if (job.status !== "queued" || !a || a.designReviewer || job.designReview)
      throw Error("Expected a fresh queued job.");
    a.designReviewer = reviewer;
    hash = designSnapshot(dir, job, reviewer);
    if (realpathSync(job.source) !== job.source || !trustedSource(job.source))
      throw Error("Untrusted Dark War origin.");
    brief = a.brief;
    evidence =
      "Design review only. Assess the local goal, exact scope and regression checks. " +
      "Return APPROVE alone on the first line only if the design is sufficiently scoped and safe. Otherwise return REJECT and explain.\n" +
      JSON.stringify({ goal: job.goal, base: job.base, paths: a.paths });
    job.status = "parked";
    job.designReview = { token };
    writeJson(file, job);
  } finally {
    release();
  }
  const temp = mkdtempSync(join(tmpdir(), "factory-design-"));
  try {
    // Codex exec requires a Git checkout even for tool-free review.
    if (reviewer === "codex")
      execFileSync("git", ["init", "--quiet"], { cwd: temp, timeout: 5000 });
    writeFileSync(join(temp, "brief.md"), brief);
    writeFileSync(join(temp, "evidence.md"), evidence);
    const result = await review(temp, reviewer, true, "", false);
    writeJson(join(dir, "design-" + token + ".json"), {
      reviewer,
      hash,
      at: Date.now(),
      result,
    });
    if (result.split(/\r?\n/, 1)[0] !== "APPROVE")
      throw Error("Design review did not approve.");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const unlock = acquire(root);
  try {
    const job: Job = JSON.parse(read(file));
    if (
      job.status !== "parked" ||
      job.designReview?.token !== token ||
      job.designReview.digest ||
      designSnapshot(dir, job, reviewer) !== hash
    )
      throw Error("Parked job changed during review.");
    job.designReview.digest = hash;
    writeJson(file, job);
  } finally {
    unlock();
  }
}

export function sync(root: string): void {
  let release: () => void;
  try {
    release = acquire(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    writeJson(join(root, "backlog-lock.json"), {
      at: Date.now(),
      pid: process.pid,
      reason: "Factory busy",
    });
    return;
  }
  try {
    rmSync(join(root, "backlog-lock.json"), { force: true });
    const issues = listIssues();
    const jobs = records(root);
    const now = Date.now();
    const ranked = issues
      .map((issue) => triage(issue, jobs, now))
      .sort(
        (a, b) =>
          Number(b.small) - Number(a.small) ||
          a.priority - b.priority ||
          a.age - b.age ||
          a.item.number - b.item.number,
      );
    const running = jobs.filter(({ job }) =>
      ACTIVE_STATUSES.includes(job.status),
    );
    let queued = Math.max(
      now,
      ...running.map(({ job }) => job.approval!.queued),
    );
    const promoted: string[] = [];
    const next: ReturnType<typeof triage>["item"][] = [],
      held: typeof next = [];
    for (const { item, held: blocked } of ranked) {
      const candidate = jobs.find(
        ({ job }) => job.issue === item.url && job.status === "parked",
      );
      if (blocked || !candidate) {
        (blocked ? held : next).push(item);
        continue;
      }
      const { job, dir, id, file } = candidate;
      held.push(item);
      if (running.length >= 3) {
        item.reason = "Queue capacity reached";
        continue;
      }
      try {
        verifyReviewed(dir, job);
      } catch {
        item.reason = "Unapproved, changed or stale parked job";
        continue;
      }
      const a = job.approval!;
      if (
        running.some((other) => {
          const paths = other.job.approval!.paths.map((p) => p.toLowerCase());
          return a.paths.some((p) =>
            matchesApprovedScope(p.toLowerCase(), paths),
          );
        })
      ) {
        item.reason = "Active path conflict";
        continue;
      }
      job.status = "queued";
      a.queued = ++queued;
      writeJson(file, job);
      running.push(candidate);
      promoted.push(id);
      item.reason = "Promoted reviewed job";
    }
    writeJson(join(root, "backlog.json"), {
      updatedAt: now,
      next,
      held,
      promoted,
    });
  } finally {
    release();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root = join(import.meta.dirname, "runs");
  const [command, id, reviewer, ...rest] = process.argv.slice(2);
  try {
    if (command === "sync" && process.argv.length === 3) sync(root);
    else if (command === "park" && id && isProvider(reviewer) && !rest.length)
      await park(root, id, reviewer);
    else
      throw Error("Usage: backlog.mts sync | park ID codex|claude|gemini|grok");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
