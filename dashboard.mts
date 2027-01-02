#!/usr/bin/env node
/** Read-only static dark factory cockpit. No server, script, network, lock, or data edits. */
import { receipts } from "./receipts.mts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PROVIDERS = ["codex", "claude", "gemini", "grok"] as const;
export type Provider = (typeof PROVIDERS)[number];
export type PidState = "live" | "stale" | "eperm" | "unknown";
export type JobCategory =
  | "active"
  | "queued"
  | "ready"
  | "verified-merged"
  | "applied"
  | "review-hold"
  | "blocked"
  | "stale"
  | "prepared"
  | "skipped"
  | "parked"
  | "contradictory"
  | "unverified-merge";

export interface DashboardOptions {
  runsDir?: string;
  trustedRepo?: string;
  outPath?: string;
  now?: number;
  checkPid?: (pid: number) => PidState;
  verifyCommit?: (sha: string, trustedRepo: string) => boolean;
}

export interface LockInfo {
  state: "idle" | "live" | "stale" | "unknown-owner";
  pid: number | null;
  at: number | null;
  note?: string;
}

export interface ProviderUsage {
  provider: Provider;
  tokens: number;
  calls: number;
  unknown: boolean;
}

export interface ProviderBalance {
  provider: Provider;
  weekly: number | null;
  fiveHour: number | null;
  at: number | null;
  source: "quota.jsonl" | "quota-after.json" | null;
  hold?: string;
  unavailable?: boolean;
}

export interface ProgressInfo {
  startedAt: number | null;
  sampledAt: number | null;
  lastProgressAt: number | null;
  idle: number | null;
  state: string;
  reason: string;
  changed: number | null;
}

export interface JobSummary {
  id: string;
  status: string;
  category: JobCategory;
  issue: { url: string; label: string } | null;
  provider: string | null;
  model: string | null;
  tokens: number;
  usageUnknown: boolean;
  hasCalls: boolean;
  verifiedSha: string | null;
  updatedAt: number | null;
  progress: ProgressInfo | null;
  flags: string[];
  holdReason?: string;
}

export interface BacklogItem {
  number: number;
  title: string;
  url: { url: string; label: string } | null;
  reason: string;
  milestones: string[];
}

export interface BacklogData {
  updatedAt: number | null;
  next: BacklogItem[];
  held: BacklogItem[];
  promoted: string[];
  missing: boolean;
}

export interface DashboardData {
  generatedAt: number;
  lock: LockInfo;
  counts: Record<string, number>;
  jobs: JobSummary[];
  active: JobSummary[];
  attention: JobSummary[];
  usage: Record<Provider, ProviderUsage>;
  balances: Record<Provider, ProviderBalance>;
  backlog: BacklogData;
  refinement: ReturnType<typeof readRefinement>;
}

const GITHUB_ISSUE =
  /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/issues\/([1-9]\d*)$/;
const HEX40 = /^[0-9a-f]{40}$/;
const INTEGRATED_RE =
  /^Integrated\s+([a-z0-9][a-z0-9-]{0,62})\s+\(([0-9a-f]{40})(?:[,\s)]|$)/;
const USAGE_LINE =
  /^([a-z]+)\s+\S+\s+(\d+)\s+\S+\s+tokens\s+([0-9,]+|unknown)\s+exit\s+/i;
const IDLE_WARN_MS = 300_000;
const ACTIVE_STALE_MS = 600_000;
const SCHEDULE_WINDOW_MS = 8 * 3_600_000;

const isProvider = (v: unknown): v is Provider =>
  typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);
const isMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 8.64e15;
const isPct = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const cleanText = (v: unknown, max = 140): string =>
  typeof v === "string"
    ? v
        .replace(/(?:\/Users\/|\/home\/)[^\s),;]+/g, "[path]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
    : "";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function validateIssueUrl(
  raw: unknown,
): { url: string; label: string } | null {
  if (typeof raw !== "string") return null;
  const m = GITHUB_ISSUE.exec(raw.trim());
  if (!m) return null;
  if (m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..")
    return null;
  return { url: raw.trim(), label: `#${m[3]}` };
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readJson(file: string): Record<string, unknown> | null {
  const raw = readText(file);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonLines(file: string): Record<string, unknown>[] {
  const raw = readText(file);
  if (!raw) return [];
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isObj(parsed)) rows.push(parsed);
    } catch {
      /* Ignore malformed JSONL line. */
    }
  }
  return rows;
}

function readMtime(file: string): number | null {
  try {
    const ms = statSync(file).mtimeMs;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

export function defaultCheckPid(pid: number): PidState {
  try {
    process.kill(pid, 0);
    return "live";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ESRCH") return "stale";
    if (code === "EPERM") return "eperm";
    return "unknown";
  }
}

export function verifyCommitInTrustedRepo(
  sha: string,
  trustedRepo: string,
): boolean {
  if (!HEX40.test(sha)) return false;
  try {
    if (
      !existsSync(trustedRepo) ||
      lstatSync(trustedRepo).isSymbolicLink() ||
      !existsSync(join(trustedRepo, ".git"))
    )
      return false;
  } catch {
    return false;
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const res = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", sha, "main", "--"],
    { cwd: trustedRepo, env, encoding: "utf8", timeout: 5000 },
  );
  return !res.error && res.status === 0;
}

function inspectLock(
  runsDir: string,
  checkPid: (pid: number) => PidState,
): LockInfo {
  const file = join(runsDir, ".checking");
  if (!existsSync(file)) return { state: "idle", pid: null, at: null };
  const parsed = readJson(file);
  const pid = parsed?.pid;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    pid > 4_194_304
  ) {
    return {
      state: "unknown-owner",
      pid: null,
      at: readMtime(file),
      note: "garbled or empty lock",
    };
  }
  const at = isMs(parsed?.at) ? parsed.at : readMtime(file);
  const probe = checkPid(pid);
  if (probe === "live") return { state: "live", pid, at };
  if (probe === "stale") return { state: "stale", pid, at };
  return {
    state: "unknown-owner",
    pid,
    at,
    note: probe === "eperm" ? "other owner" : "unverifiable owner",
  };
}

function parseBacklogItems(raw: unknown): BacklogItem[] {
  if (!Array.isArray(raw)) return [];
  const items: BacklogItem[] = [];
  for (const entry of raw) {
    if (!isObj(entry)) continue;
    const num = entry.number;
    if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) continue;
    const milestones = Array.isArray(entry.milestones)
      ? entry.milestones
          .map((m) => cleanText(m, 240))
          .filter(Boolean)
          .slice(0, 6)
      : [];
    items.push({
      number: num,
      title: cleanText(entry.title, 120) || `Issue #${num}`,
      url: validateIssueUrl(entry.url),
      reason: cleanText(entry.reason, 160),
      milestones,
    });
  }
  return items;
}

function readBacklog(runsDir: string): BacklogData {
  const data = readJson(join(runsDir, "backlog.json"));
  if (!data)
    return { updatedAt: null, next: [], held: [], promoted: [], missing: true };
  return {
    updatedAt: isMs(data.updatedAt) ? data.updatedAt : null,
    next: parseBacklogItems(data.next),
    held: parseBacklogItems(data.held),
    promoted: Array.isArray(data.promoted)
      ? data.promoted.map((p) => cleanText(p, 48)).filter(Boolean)
      : [],
    missing: false,
  };
}

function readRefinement(root: string) {
  const row = readJson(join(root, "refinement.json"));
  if (!row || !isMs(row.updatedAt)) return null;
  const number =
    typeof row.number === "number" &&
    Number.isSafeInteger(row.number) &&
    row.number > 0
      ? row.number
      : null;
  return {
    updatedAt: row.updatedAt,
    state: cleanText(row.state, 24),
    reason: cleanText(row.reason, 200),
    jobId: cleanText(row.jobId, 64),
    planner: isProvider(row.planner) ? row.planner : null,
    reviewer: isProvider(row.reviewer) ? row.reviewer : null,
    tokens:
      typeof row.tokens === "number" &&
      Number.isSafeInteger(row.tokens) &&
      row.tokens >= 0
        ? row.tokens
        : null,
    issue: number
      ? validateIssueUrl("https://github.com/kylirh/dark-war/issues/" + number)
      : null,
  };
}

export function collectDashboardData(
  options: DashboardOptions = {},
): DashboardData {
  const runsDir = resolve(options.runsDir ?? join(import.meta.dirname, "runs"));
  const trustedRepo = resolve(
    options.trustedRepo ?? join(import.meta.dirname, "../dark-war"),
  );
  const now = options.now ?? Date.now();
  const checkPid = options.checkPid ?? defaultCheckPid;
  const verifyCommit = options.verifyCommit ?? verifyCommitInTrustedRepo;

  const lock = inspectLock(runsDir, checkPid);
  const usage = Object.fromEntries(
    PROVIDERS.map((p) => [
      p,
      { provider: p, tokens: 0, calls: 0, unknown: false },
    ]),
  ) as Record<Provider, ProviderUsage>;
  const balances = Object.fromEntries(
    PROVIDERS.map((p) => [
      p,
      { provider: p, weekly: null, fiveHour: null, at: null, source: null },
    ]),
  ) as Record<Provider, ProviderBalance>;

  const updateBalance = (
    provider: Provider,
    at: number,
    rem: unknown,
    source: "quota.jsonl" | "quota-after.json",
    hold?: string,
  ): void => {
    const cur = balances[provider];
    if (cur.at !== null && at < cur.at) return;
    const obj = isObj(rem) ? rem : null;
    balances[provider] = {
      provider,
      weekly: obj && isPct(obj.weekly) ? obj.weekly : null,
      fiveHour: obj && isPct(obj.fiveHour) ? obj.fiveHour : null,
      at,
      source,
      ...(hold ? { hold } : {}),
      ...(rem === null ? { unavailable: true } : {}),
    };
  };

  const appliedIds = new Set<string>();
  for (const row of readJsonLines(join(runsDir, "history.jsonl"))) {
    if (row.applied === true && typeof row.id === "string")
      appliedIds.add(row.id);
  }

  let entries: string[] = [];
  try {
    entries = readdirSync(runsDir).filter((name) => !name.startsWith("."));
  } catch {
    entries = [];
  }

  const jobs: JobSummary[] = [];
  for (const id of entries) {
    const dir = join(runsDir, id);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const jobFile = join(dir, "job.json");
    const job = readJson(jobFile);
    if (!job) continue;

    const status = cleanText(job.status, 40) || "unknown";
    const approval = isObj(job.approval) ? job.approval : null;
    const routing = readJson(join(dir, "routing.json"));
    const selected =
      routing && isObj(routing.selected) ? routing.selected : null;
    const calls = readJsonLines(join(dir, "calls.jsonl"));
    const lastCall = calls.at(-1);

    let provider =
      cleanText(selected?.provider, 24) ||
      cleanText(lastCall?.role, 24) ||
      (approval && cleanText(approval.builder, 24) !== "auto"
        ? cleanText(approval.builder, 24)
        : "") ||
      null;
    if (provider === "auto") provider = null;
    const model =
      cleanText(selected?.model, 48) ||
      cleanText(lastCall?.model, 48) ||
      cleanText(approval?.model, 48) ||
      null;

    const timestamps: number[] = [];
    const addTs = (v: unknown) => {
      if (isMs(v)) timestamps.push(v);
    };
    addTs(readMtime(jobFile));
    addTs(approval?.queued);
    for (const c of calls) addTs(c.start);

    // Usage log
    const usageRaw = readText(join(dir, "usage.log"));
    let jobTokens = 0;
    let jobUsageUnknown = false;
    if (usageRaw !== null) {
      const lines = usageRaw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length) jobUsageUnknown = true;
      for (const line of lines) {
        const m = USAGE_LINE.exec(line);
        if (!m || !isProvider(m[1])) {
          jobUsageUnknown = true;
          continue;
        }
        const p = m[1];
        usage[p].calls += 1;
        addTs(Number(m[2]));
        if (m[3].toLowerCase() === "unknown") {
          usage[p].unknown = true;
          jobUsageUnknown = true;
        } else {
          const n = Number(m[3].replaceAll(",", ""));
          if (Number.isFinite(n) && n >= 0) {
            usage[p].tokens += n;
            jobTokens += n;
          } else {
            usage[p].unknown = true;
            jobUsageUnknown = true;
          }
        }
      }
    }

    // Quota telemetry
    for (const q of readJsonLines(join(dir, "quota.jsonl"))) {
      if (!isProvider(q.role) || !isMs(q.checkedAt)) continue;
      addTs(q.checkedAt);
      updateBalance(
        q.role,
        q.checkedAt,
        q.remaining ?? null,
        "quota.jsonl",
        cleanText(q.skip, 100) || undefined,
      );
    }
    const qaFile = join(dir, "quota-after.json");
    const qa = readJson(qaFile);
    const qaMtime = readMtime(qaFile);
    if (qa && isProvider(qa.provider) && qaMtime !== null) {
      addTs(qaMtime);
      updateBalance(
        qa.provider,
        qaMtime,
        qa.after ?? null,
        "quota-after.json",
        cleanText(qa.hold, 100) || undefined,
      );
    }

    // Progress telemetry
    const progRaw = readJson(join(dir, "progress.json"));
    let progress: ProgressInfo | null = null;
    if (progRaw) {
      progress = {
        startedAt: isMs(progRaw.startedAt) ? progRaw.startedAt : null,
        sampledAt: isMs(progRaw.sampledAt) ? progRaw.sampledAt : null,
        lastProgressAt: isMs(progRaw.lastProgressAt)
          ? progRaw.lastProgressAt
          : null,
        idle:
          typeof progRaw.idle === "number" &&
          Number.isFinite(progRaw.idle) &&
          progRaw.idle >= 0
            ? progRaw.idle
            : null,
        state: cleanText(progRaw.state, 32) || "unknown",
        reason: cleanText(progRaw.reason, 120),
        changed:
          typeof progRaw.changed === "number" &&
          Number.isInteger(progRaw.changed) &&
          progRaw.changed >= 0
            ? progRaw.changed
            : null,
      };
      addTs(progress.sampledAt);
      addTs(progress.lastProgressAt);
      addTs(progress.startedAt);
    }

    // Integration evidence
    const intFile = join(dir, "integration-result.txt");
    const intRaw = readText(intFile);
    const intLine = intRaw
      ? (intRaw
          .split("\n")
          .map((l) => l.trim())
          .find(Boolean) ?? "")
      : "";
    if (intLine) addTs(readMtime(intFile));

    const claimsIntegrated = /^Integrated\b/.test(intLine);
    const isReviewHoldText = /^Review hold\b/i.test(intLine);
    const shaMatch = claimsIntegrated ? INTEGRATED_RE.exec(intLine) : null;
    const candidateSha = shaMatch && shaMatch[1] === id ? shaMatch[2] : null;
    const commitVerified =
      job.source === trustedRepo && candidateSha
        ? verifyCommit(candidateSha, trustedRepo)
        : false;

    const flags: string[] = [];
    const hasCalls = calls.length > 0;
    if (
      (hasCalls ||
        [
          "ready-for-inspection",
          "review-required",
          "checks-passed",
          "blocked",
        ].includes(status)) &&
      usageRaw === null
    ) {
      flags.push("missing telemetry");
      jobUsageUnknown = true;
      for (const c of calls) {
        if (isProvider(c.role)) usage[c.role].unknown = true;
      }
    } else if (jobUsageUnknown) {
      flags.push("unknown usage");
    }

    const isActiveStatus = status === "running" || status === "checking";
    const activeStale =
      isActiveStatus &&
      (lock.state === "idle" ||
        lock.state === "stale" ||
        progress?.state === "warn" ||
        progress?.state === "stop" ||
        (progress?.idle !== null &&
          progress?.idle !== undefined &&
          progress.idle >= IDLE_WARN_MS) ||
        (progress?.sampledAt !== null &&
          progress?.sampledAt !== undefined &&
          now - progress.sampledAt >= ACTIVE_STALE_MS));
    if (isActiveStatus && !progress) flags.push("no progress telemetry");
    if (isActiveStatus && (lock.state === "idle" || lock.state === "stale"))
      flags.push("stale lock");

    const scheduleStale =
      status === "scheduled" &&
      isMs(job.at) &&
      now > job.at + SCHEDULE_WINDOW_MS;

    const compatibleWithMerge = [
      "ready-for-inspection",
      "checks-passed",
      "merged",
      "integrated",
    ].includes(status);

    let category: JobCategory;
    let verifiedSha: string | null = null;
    let holdReason: string | undefined;

    if (claimsIntegrated && !compatibleWithMerge) {
      category = "contradictory";
      flags.push("contradictory outcome");
    } else if (claimsIntegrated && commitVerified && candidateSha) {
      category = "verified-merged";
      verifiedSha = candidateSha;
    } else if (claimsIntegrated) {
      category = "unverified-merge";
      flags.push(
        job.source !== trustedRepo
          ? "different repository"
          : candidateSha
            ? "commit not on main"
            : "invalid commit sha",
      );
    } else if (status === "review-required" || isReviewHoldText) {
      category = "review-hold";
      if (isReviewHoldText) holdReason = cleanText(intLine, 120);
    } else if (status === "blocked" || status === "failed") {
      category = "blocked";
    } else if (activeStale || scheduleStale || status === "recheck") {
      category = "stale";
    } else if (isActiveStatus) {
      category = "active";
    } else if (appliedIds.has(id)) {
      category = "applied";
    } else if (status === "queued" || status === "scheduled") {
      category = "queued";
    } else if (
      status === "ready-for-inspection" ||
      status === "checks-passed"
    ) {
      category = "ready";
    } else {
      category =
        status === "parked"
          ? "parked"
          : status === "prepared"
            ? "prepared"
            : "skipped";
    }

    jobs.push({
      id,
      status,
      category,
      issue: validateIssueUrl(job.issue),
      provider,
      model,
      tokens: jobTokens,
      usageUnknown: jobUsageUnknown,
      hasCalls,
      verifiedSha,
      updatedAt: timestamps.length ? Math.max(...timestamps) : null,
      progress,
      flags,
      holdReason,
    });
  }

  for (const r of receipts(runsDir)) {
    const ok = verifyCommit(r.commit, trustedRepo);
    let tokens = 0,
      unknown = false;
    for (const line of r.usage) {
      const m = USAGE_LINE.exec(line);
      if (!m || !isProvider(m[1])) {
        unknown = true;
        continue;
      }
      const row = usage[m[1]];
      row.calls++;
      const n = Number(m[3].replaceAll(",", ""));
      if (Number.isFinite(n)) {
        row.tokens += n;
        tokens += n;
      } else {
        row.unknown = true;
        unknown = true;
      }
    }
    jobs.push({
      id: r.id,
      status: "integrated",
      category: ok ? "verified-merged" : "unverified-merge",
      issue: validateIssueUrl(r.issue),
      provider: cleanText(r.provider, 24) || null,
      model: cleanText(r.model, 48) || null,
      tokens,
      usageUnknown: unknown,
      hasCalls: r.starts.length > 0,
      verifiedSha: ok ? r.commit : null,
      updatedAt: r.at,
      progress: null,
      flags: ok ? [] : ["commit not on main"],
    });
  }
  jobs.sort(
    (a, b) =>
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id),
  );

  const counts: Record<string, number> = {
    active: 0,
    queued: 0,
    ready: 0,
    "verified-merged": 0,
    applied: 0,
    "review-hold": 0,
    blocked: 0,
    stale: 0,
    prepared: 0,
    skipped: 0,
    parked: 0,
    attention: 0,
  };
  for (const j of jobs) {
    if (j.category in counts) counts[j.category] += 1;
  }
  const active = jobs.filter(
    (j) =>
      j.category === "active" ||
      j.status === "running" ||
      j.status === "checking",
  );
  const attention = jobs.filter((j) =>
    [
      "contradictory",
      "unverified-merge",
      "review-hold",
      "blocked",
      "stale",
    ].includes(j.category),
  );
  counts.attention = attention.length;
  // A reviewed job can enter the queue after the last issue sync.
  const backlog = readBacklog(runsDir);
  const assigned = new Set(
    jobs
      .filter((j) => j.category === "queued" || j.category === "active")
      .map((j) => j.issue?.url)
      .filter(Boolean),
  );
  backlog.next = backlog.next.filter(
    (item) => !item.url || !assigned.has(item.url.url),
  );

  return {
    generatedAt: now,
    lock,
    counts,
    jobs,
    active,
    attention,
    usage,
    balances,
    backlog,
    refinement: readRefinement(runsDir),
  };
}

function fmtTs(ms: number | null): string {
  if (ms === null) return "—";
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function fmtDur(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function fmtTokens(tokens: number, unknown: boolean, calls: number): string {
  if (!calls && !tokens && !unknown) return "—";
  if (unknown)
    return tokens > 0
      ? `${tokens.toLocaleString("en-US")} + unknown`
      : "unknown";
  return tokens.toLocaleString("en-US");
}

function issueLink(issue: { url: string; label: string } | null): string {
  if (!issue) return `<span class="muted">—</span>`;
  return `<a href="${escapeHtml(issue.url)}" rel="noopener">${escapeHtml(issue.label)}</a>`;
}

function badge(cat: JobCategory): string {
  const labels: Record<JobCategory, [string, string]> = {
    active: ["active", "aqua"],
    queued: ["queued", "slate"],
    ready: ["ready", "aqua"],
    "verified-merged": ["merged", "ok"],
    applied: ["applied", "info"],
    "review-hold": ["review hold", "warn"],
    blocked: ["blocked", "err"],
    stale: ["stale", "warn"],
    prepared: ["prepared", "slate"],
    skipped: ["skipped", "warn"],
    parked: ["parked", "slate"],
    contradictory: ["contradictory", "err"],
    "unverified-merge": ["unverified merge", "warn"],
  };
  const [label, tone] = labels[cat];
  return `<span class="pill ${tone}">${escapeHtml(label)}</span>`;
}

function renderBacklogList(items: BacklogItem[]): string {
  if (!items.length) return `<p class="muted">None.</p>`;
  const row = (it: BacklogItem) =>
    `<li><div class="issue">${it.url ? issueLink(it.url) : `<span class="mono">#${it.number}</span>`} <strong>${escapeHtml(it.title)}</strong></div>
    <div class="sub">${escapeHtml(it.reason)}</div>
    ${it.milestones.length ? `<details><summary>Suggested steps</summary><ol>${it.milestones.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ol></details>` : ""}</li>`;
  const head = `<ul class="list">${items.slice(0, 5).map(row).join("")}</ul>`;
  if (items.length <= 5) return head;
  return (
    head +
    `<details><summary>Show ${items.length - 5} more</summary><ul class="list">${items
      .slice(5)
      .map(row)
      .join("")}</ul></details>`
  );
}

export function renderDashboardHtml(data: DashboardData): string {
  const r = data.refinement;
  const design = r
    ? `<section class="card">
    <h2>Latest issue refinement · ${escapeHtml(fmtTs(r.updatedAt))}</h2>
    <div class="row-top">
      <span class="pill ${r.state === "completed" ? "ok" : "warn"}">${escapeHtml(r.state)}</span>
      ${r.issue ? issueLink(r.issue) : ""}
      <strong>${escapeHtml(r.jobId)}</strong>
      <span class="muted">${escapeHtml([r.planner && "Plan by " + r.planner, r.reviewer && "Review by " + r.reviewer, r.tokens !== null && r.tokens.toLocaleString("en-US") + " reported tokens"].filter(Boolean).join(" · "))}</span>
    </div>
    <div class="sub">${escapeHtml(r.reason)}</div></section>`
    : "";
  const lockTone =
    data.lock.state === "live"
      ? "aqua"
      : data.lock.state === "idle"
        ? "slate"
        : "warn";
  const lockText =
    data.lock.state === "idle"
      ? "Factory idle"
      : data.lock.state === "live"
        ? `Lock live · PID ${data.lock.pid}`
        : data.lock.state === "stale"
          ? `Lock stale · PID ${data.lock.pid}`
          : `Lock unknown owner${data.lock.note ? ` (${data.lock.note})` : ""}`;

  const holdCounts = new Map<string, number>();
  for (const { reason } of data.backlog.held)
    holdCounts.set(reason, (holdCounts.get(reason) ?? 0) + 1);

  const jobRow = (j: JobSummary) => `<tr>
    <td class="mono">${escapeHtml(j.id)}</td>
    <td>${issueLink(j.issue)}</td>
    <td>${badge(j.category)}${j.flags.map((f) => ` <span class="pill slate">${escapeHtml(f)}</span>`).join("")}</td>
    <td>${escapeHtml([j.provider, j.model].filter(Boolean).join(" / ") || "—")}</td>
    <td class="mono">${escapeHtml(fmtTokens(j.tokens, j.usageUnknown, j.hasCalls ? 1 : 0))}</td>
    <td class="mono">${j.verifiedSha ? escapeHtml(j.verifiedSha.slice(0, 10)) : "—"}</td>
    <td class="mono">${escapeHtml(fmtTs(j.updatedAt))}</td>
  </tr>`;

  const pct = (n: number | null) =>
    n === null ? "—" : Number(n.toFixed(1)) + "%";
  const providerRows = PROVIDERS.map((p) => {
    const u = data.usage[p];
    const b = data.balances[p];
    const bal =
      b.at === null
        ? `<span class="pill slate">missing telemetry</span>`
        : b.unavailable
          ? `<span class="pill warn">unavailable</span>`
          : `<span class="mono">Weekly ${pct(b.weekly)} · 5h ${p === "grok" ? "n/a" : pct(b.fiveHour)}</span>`;
    return `<tr>
      <td class="mono">${p}</td>
      <td class="mono">${escapeHtml(fmtTokens(u.tokens, u.unknown, u.calls))}</td>
      <td class="mono">${u.calls}</td>
      <td>${bal}${b.hold ? ` <span class="pill warn">${escapeHtml(b.hold)}</span>` : ""}</td>
      <td class="mono">${b.at !== null ? `${escapeHtml(fmtTs(b.at))}` : "—"}</td>
    </tr>`;
  }).join("");

  const providerHolds = PROVIDERS.map((p) => data.balances[p]).filter(
    (b) => b.hold || b.unavailable,
  );

  const activeHtml = data.active.length
    ? `<ul class="list">${data.active
        .map(
          (
            j,
          ) => `<li><div class="row-top"><span class="mono">${escapeHtml(j.id)}</span> ${badge(j.category)} ${issueLink(j.issue)} <span class="muted">${escapeHtml([j.provider, j.model].filter(Boolean).join(" / ") || "unrouted")}</span></div>
          <div class="sub">${
            j.progress
              ? `state ${escapeHtml(j.progress.state)} · changed ${j.progress.changed ?? "—"} · idle ${escapeHtml(fmtDur(j.progress.idle))} · sampled ${escapeHtml(fmtTs(j.progress.sampledAt))}${j.progress.reason ? ` · ${escapeHtml(j.progress.reason)}` : ""}`
              : `<span class="pill slate">missing progress telemetry</span>`
          }</div></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No active jobs.</p>`;

  const attentionItem = (j: JobSummary) =>
    `<li><div class="row-top"><span class="mono">${escapeHtml(j.id)}</span> ${badge(j.category)} ${issueLink(j.issue)} ${j.flags.map((f) => `<span class="pill slate">${escapeHtml(f)}</span>`).join("")}</div>${
      j.holdReason
        ? `<div class="sub">${escapeHtml(j.holdReason)}</div>`
        : `<div class="sub">status ${escapeHtml(j.status)} · updated ${escapeHtml(fmtTs(j.updatedAt))}</div>`
    }</li>`;
  const attentionHtml = data.attention.length
    ? `<ul class="list">${data.attention.slice(0, 6).map(attentionItem).join("")}</ul>` +
      (data.attention.length > 6
        ? `<details><summary>Show ${data.attention.length - 6} more</summary><ul class="list">${data.attention.slice(6).map(attentionItem).join("")}</ul></details>`
        : "")
    : `<p class="muted">No items requiring attention.</p>`;

  const recentHead = data.jobs.slice(0, 8);
  const recentRest = data.jobs.slice(8);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Dark Factory · Dashboard</title>
<style>
:root{--bg:#0b0f14;--card:#121821;--line:#222d3a;--ink:#e6edf3;--muted:#8b9bb0;--aqua:#38bdf8;--ok:#34d399;--warn:#f59e0b;--err:#f87171;--info:#60a5fa}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;padding:24px}
.wrap{max-width:1120px;margin:0 auto;display:grid;gap:18px}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;border-bottom:1px solid var(--line);padding-bottom:14px}
h1{margin:0;font-size:20px;letter-spacing:.02em;font-weight:600}
h1 span{color:var(--aqua)}
h2{margin:0 0 12px;font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;color:var(--muted);font-size:12px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:10px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px}
.kpi b{display:block;font-size:22px;font-weight:600;color:var(--ink)}
.kpi span{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;min-width:0}
.list{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.list li{padding-bottom:10px;border-bottom:1px solid #1a222d}
.list li:last-child{padding-bottom:0;border-bottom:0}
.row-top{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.sub{color:var(--muted);font-size:12px;margin-top:3px}
.muted{color:var(--muted)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:500;border:1px solid transparent}
.pill.aqua{color:var(--aqua);border-color:rgba(56,189,248,.35);background:rgba(56,189,248,.1)}
.pill.ok{color:var(--ok);border-color:rgba(52,211,153,.35);background:rgba(52,211,153,.1)}
.pill.info{color:var(--info);border-color:rgba(96,165,250,.35);background:rgba(96,165,250,.1)}
.pill.warn{color:var(--warn);border-color:rgba(245,158,11,.35);background:rgba(245,158,11,.1)}
.pill.err{color:var(--err);border-color:rgba(248,113,113,.35);background:rgba(248,113,113,.1)}
.pill.slate{color:var(--muted);border-color:var(--line);background:rgba(139,155,176,.08)}
a{color:var(--aqua);text-decoration:none}
a:hover{text-decoration:underline}
.tbl{width:100%;border-collapse:collapse;font-size:13px}
.tbl th,.tbl td{text-align:left;padding:8px 10px;border-bottom:1px solid #1a222d;vertical-align:top}
.tbl th{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em;font-weight:600}
.scroll{overflow-x:auto}
details{margin-top:10px}
summary{cursor:pointer;color:var(--aqua);font-size:12px}
.wrap{grid-template-columns:minmax(0,1fr)}.issue{display:flex;gap:8px;align-items:baseline}.issue a{flex-shrink:0}.list li{overflow-wrap:anywhere;min-width:0}.kpi:nth-child(4) b{color:var(--ok)}.kpi:nth-child(6) b,.kpi:nth-child(7) b{color:var(--warn)}
@media(max-width:640px){.kpis{grid-template-columns:repeat(3,1fr)}body{padding:14px}.grid{grid-template-columns:1fr}.kpi b{font-size:18px}.tbl th,.tbl td{padding:6px}}
</style>
</head>
<body>
<div class="wrap">
<header>
  <h1>Dark Factory <span>Dashboard</span></h1>
  <div class="meta">
    <span class="pill ${lockTone}">${escapeHtml(lockText)}</span>
    ${data.lock.at ? `<span class="mono">lock ${escapeHtml(fmtTs(data.lock.at))}</span>` : ""}
    <span class="mono">generated ${escapeHtml(fmtTs(data.generatedAt))}</span>
  </div>
</header>

<section class="kpis" aria-label="Queue counts">
  ${(
    [
      ["Active", data.counts.active],
      ["Queued", data.counts.queued],
      ["Ready", data.counts.ready],
      ["Merged", data.counts["verified-merged"]],
      ["Applied", data.counts.applied],
      ["Review Hold", data.counts["review-hold"]],
      ["Blocked", data.counts.blocked],
      ["Stale", data.counts.stale],
      ["Parked", data.counts.parked],
    ] as const
  )
    .map(([k, v]) => `<div class="kpi"><b>${v}</b><span>${k}</span></div>`)
    .join("")}
</section>

${design}
<div class="grid">
  <section class="card"><h2>Active jobs</h2>${activeHtml}</section>
  <section class="card"><h2>Attention (${data.attention.length})</h2>${attentionHtml}</section>
</div>

<section class="card">
  <h2>Provider usage · Latest recorded balances</h2>
  <div class="scroll"><table class="tbl"><thead><tr><th>Provider</th><th>Total Tokens</th><th>Calls</th><th>Latest Balance</th><th>Recorded At</th></tr></thead><tbody>${providerRows}</tbody></table></div>
</section>

<div class="grid">
  <section class="card">
    <h2>Ranked backlog (${data.backlog.next.length}) ${data.backlog.missing ? `<span class="pill slate">missing telemetry</span>` : `<span class="mono muted">${escapeHtml(fmtTs(data.backlog.updatedAt))}</span>`}</h2>
    ${renderBacklogList(data.backlog.next)}
  </section>
  <section class="card">
    <h2>Backlog holds (${data.backlog.held.length})</h2>
    <div class="row-top" style="margin-bottom:12px">${[...holdCounts].map(([reason, n]) => `<span class="pill slate">${n} · ${escapeHtml(reason)}</span>`).join("")}</div>
    ${data.backlog.promoted.length ? `<p>Queued this sync · ${escapeHtml(data.backlog.promoted.join(", "))}</p>` : ""}
    ${
      providerHolds.length
        ? `<ul class="list" style="margin-bottom:12px">${providerHolds
            .map(
              (b) =>
                `<li><span class="mono">${b.provider}</span> <span class="pill warn">${escapeHtml(b.hold ?? "balance unavailable")}</span> <span class="mono muted">${escapeHtml(fmtTs(b.at))}</span></li>`,
            )
            .join("")}</ul>`
        : ""
    }
    ${renderBacklogList(data.backlog.held)}
  </section>
</div>

<section class="card">
  <h2>Recent Work (${data.jobs.length})</h2>
  ${
    data.jobs.length
      ? `<div class="scroll"><table class="tbl"><thead><tr><th>Job</th><th>Issue</th><th>Outcome</th><th>Provider / Model</th><th>Tokens</th><th>Verified SHA</th><th>Updated</th></tr></thead><tbody>${recentHead.map(jobRow).join("")}</tbody></table></div>` +
        (recentRest.length
          ? `<details><summary>Show ${recentRest.length} older jobs</summary><div class="scroll"><table class="tbl"><tbody>${recentRest.map(jobRow).join("")}</tbody></table></div></details>`
          : "")
      : `<p class="muted">No runs recorded.</p>`
  }
</section>
</div>
</body>
</html>
`;
}

export function writeDashboard(options: DashboardOptions = {}): string {
  const runsDir = resolve(options.runsDir ?? join(import.meta.dirname, "runs"));
  const outPath = resolve(options.outPath ?? join(runsDir, "dashboard.html"));
  const data = collectDashboardData({ ...options, runsDir });
  const html = renderDashboardHtml(data);
  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = join(dirname(outPath), `.dashboard.html.${randomUUID()}`);
  try {
    writeFileSync(tmp, html, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, outPath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* Ignore cleanup error. */
    }
    throw err;
  }
  return outPath;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const out = writeDashboard();
  console.log(out);
}
