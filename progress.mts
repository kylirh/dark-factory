/** Track approved exact-file hashes so idle builders can be warned or stopped. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const IDLE_WARN_MS = 300_000;
export const IDLE_STOP_MS = 600_000;
const MAX_FILES = 64;
const MAX_FILE_BYTES = 1_048_576;
const EXACT_PATH = /^([\w.-]+\/)*[\w.-]+$/;

export type Quota = { weekly: number; fiveHour: number | null };
export type ReadHook = (fullPath: string) => void;

export type ProgressRecord = {
  startedAt: number;
  sampledAt: number;
  lastProgressAt: number;
  idle: number;
  state: string;
  reason: string;
  changed: number;
};

export type SampleResult = {
  warn: boolean;
  stop: boolean;
  reason: string;
  record: ProgressRecord;
};

type FileView = { hash: string | null; observable: boolean };

export type ProgressTracker = {
  dir: string;
  work: string;
  paths: string[];
  enabled: boolean;
  startedAt: number;
  lastProgressAt: number;
  sampledAt: number;
  baseline: Map<string, string | null>;
  last: Map<string, string | null>;
  quotaAtProgress: Quota;
  blind: boolean;
  changed: number;
  hook?: ReadHook;
};

function enoent(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code: unknown }).code === "ENOENT"
  );
}

export function exactApprovedPaths(paths: string[]): string[] | undefined {
  if (!paths.length || paths.length > MAX_FILES) return undefined;
  const unique: string[] = [];
  for (const path of paths) {
    if (
      path.endsWith("/*") ||
      path.endsWith("/**") ||
      !EXACT_PATH.test(path) ||
      path
        .split("/")
        .some((part) => part === "." || part === ".." || part === ".git")
    )
      return undefined;
    if (!unique.includes(path)) unique.push(path);
  }
  return unique;
}

function recheck(
  nodes: { path: string; dev: number; ino: number; dir: boolean }[],
): boolean {
  for (const node of nodes) {
    let st;
    try {
      st = lstatSync(node.path);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || st.dev !== node.dev || st.ino !== node.ino)
      return false;
    if (node.dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)
      return false;
  }
  return true;
}

export function readApprovedFile(
  work: string,
  rel: string,
  hook?: ReadHook,
): FileView {
  try {
    if (!exactApprovedPaths([rel])) return { hash: null, observable: false };
    const parts = rel.split("/");
    const nodes: { path: string; dev: number; ino: number; dir: boolean }[] =
      [];
    let workStat;
    try {
      workStat = lstatSync(work);
    } catch {
      return { hash: null, observable: false };
    }
    if (workStat.isSymbolicLink() || !workStat.isDirectory())
      return { hash: null, observable: false };
    nodes.push({
      path: work,
      dev: workStat.dev,
      ino: workStat.ino,
      dir: true,
    });
    let current = work;
    for (let i = 0; i < parts.length - 1; i++) {
      current = join(current, parts[i]!);
      let st;
      try {
        st = lstatSync(current);
      } catch (error) {
        if (enoent(error)) {
          if (!recheck(nodes)) return { hash: null, observable: false };
          return { hash: null, observable: true };
        }
        return { hash: null, observable: false };
      }
      if (st.isSymbolicLink() || !st.isDirectory())
        return { hash: null, observable: false };
      nodes.push({ path: current, dev: st.dev, ino: st.ino, dir: true });
    }
    const full = join(work, rel);
    let leaf;
    try {
      leaf = lstatSync(full);
    } catch (error) {
      if (enoent(error)) {
        if (!recheck(nodes)) return { hash: null, observable: false };
        return { hash: null, observable: true };
      }
      return { hash: null, observable: false };
    }
    if (
      leaf.isSymbolicLink() ||
      !leaf.isFile() ||
      leaf.nlink !== 1 ||
      leaf.size > MAX_FILE_BYTES
    )
      return { hash: null, observable: false };
    nodes.push({ path: full, dev: leaf.dev, ino: leaf.ino, dir: false });
    if (!recheck(nodes)) return { hash: null, observable: false };
    hook?.(full);
    if (typeof constants.O_NOFOLLOW !== "number")
      return { hash: null, observable: false };
    const fd = openSync(
      full,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd);
      if (
        st.dev !== leaf.dev ||
        st.ino !== leaf.ino ||
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size > MAX_FILE_BYTES
      )
        return { hash: null, observable: false };
      if (!recheck(nodes)) return { hash: null, observable: false };
      const buf = Buffer.alloc(st.size);
      let offset = 0;
      while (offset < st.size) {
        const n = readSync(fd, buf, offset, st.size - offset, offset);
        if (n <= 0) return { hash: null, observable: false };
        offset += n;
      }
      return {
        hash: createHash("sha256").update(buf).digest("hex"),
        observable: true,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { hash: null, observable: false };
  }
}

function snapshot(tracker: ProgressTracker): {
  hashes: Map<string, string | null>;
  observable: boolean;
} {
  const hashes = new Map<string, string | null>();
  let observable = tracker.enabled;
  for (const path of tracker.paths) {
    const view = readApprovedFile(tracker.work, path, tracker.hook);
    hashes.set(path, view.hash);
    if (!view.observable) observable = false;
  }
  return { hashes, observable };
}

function changedCount(
  baseline: Map<string, string | null>,
  current: Map<string, string | null>,
): number {
  let n = 0;
  for (const [path, hash] of current) if (baseline.get(path) !== hash) n++;
  return n;
}

function hashesDiffer(
  previous: Map<string, string | null>,
  current: Map<string, string | null>,
): boolean {
  if (previous.size !== current.size) return true;
  for (const [path, hash] of current)
    if (previous.get(path) !== hash) return true;
  return false;
}

function quotaDrop(from: Quota, to: Quota): boolean {
  if (from.weekly - to.weekly >= 1.5) return true;
  return (
    from.fiveHour !== null &&
    to.fiveHour !== null &&
    from.fiveHour - to.fiveHour >= 5
  );
}

export function writeProgress(dir: string, record: ProgressRecord): void {
  const tmp = join(dir, "progress.json." + randomUUID());
  writeFileSync(tmp, JSON.stringify(record) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  renameSync(tmp, join(dir, "progress.json"));
}

function recordOf(
  tracker: ProgressTracker,
  now: number,
  state: string,
  reason: string,
): ProgressRecord {
  return {
    startedAt: tracker.startedAt,
    sampledAt: now,
    lastProgressAt: tracker.lastProgressAt,
    idle: Math.max(0, now - tracker.lastProgressAt),
    state,
    reason,
    changed: tracker.changed,
  };
}

function persist(
  tracker: ProgressTracker,
  now: number,
  state: string,
  reason: string,
): ProgressRecord {
  const record = recordOf(tracker, now, state, reason);
  writeProgress(tracker.dir, record);
  return record;
}

export function startProgress(
  dir: string,
  work: string,
  paths: string[],
  now: number,
  quota: Quota,
  hook?: ReadHook,
): ProgressTracker {
  const exact = exactApprovedPaths(paths);
  const tracker: ProgressTracker = {
    dir,
    work,
    paths: exact ?? [],
    enabled: !!exact,
    startedAt: now,
    lastProgressAt: now,
    sampledAt: now,
    baseline: new Map(),
    last: new Map(),
    quotaAtProgress: quota,
    blind: !exact,
    changed: 0,
    hook,
  };
  if (!exact) {
    persist(tracker, now, "disabled", "Idle stop needs approved exact files");
    return tracker;
  }
  const snap = snapshot(tracker);
  tracker.baseline = snap.hashes;
  tracker.last = snap.hashes;
  tracker.blind = !snap.observable;
  persist(
    tracker,
    now,
    snap.observable ? "launch" : "unobservable",
    snap.observable
      ? "Watching approved files"
      : "Approved files are not fully observable",
  );
  return tracker;
}

export function sampleProgress(
  tracker: ProgressTracker,
  now: number,
  quota: Quota | null,
): SampleResult {
  tracker.sampledAt = now;
  if (!tracker.enabled) {
    const record = persist(
      tracker,
      now,
      "disabled",
      "Idle stop needs approved exact files",
    );
    return { warn: false, stop: false, reason: record.reason, record };
  }
  const snap = snapshot(tracker);
  tracker.changed = changedCount(tracker.baseline, snap.hashes);
  if (!snap.observable) {
    tracker.blind = true;
    tracker.last = snap.hashes;
    const record = persist(
      tracker,
      now,
      "unobservable",
      "Approved files are not fully observable",
    );
    return { warn: false, stop: false, reason: record.reason, record };
  }
  if (hashesDiffer(tracker.last, snap.hashes)) {
    tracker.last = snap.hashes;
    tracker.lastProgressAt = now;
    tracker.blind = false;
    if (quota) tracker.quotaAtProgress = quota;
    const record = persist(tracker, now, "progress", "Approved file changed");
    return { warn: false, stop: false, reason: record.reason, record };
  }
  tracker.last = snap.hashes;
  const idle = now - tracker.lastProgressAt;
  if (tracker.blind) {
    const record = persist(
      tracker,
      now,
      "unobservable",
      "Approved files were not continuously observable",
    );
    return { warn: false, stop: false, reason: record.reason, record };
  }
  if (idle >= IDLE_STOP_MS) {
    const reason = "No progress on approved files for 10 minutes";
    const record = persist(tracker, now, "stop", reason);
    return { warn: false, stop: true, reason, record };
  }
  if (
    idle >= IDLE_WARN_MS &&
    quota &&
    quotaDrop(tracker.quotaAtProgress, quota)
  ) {
    const reason = "Idle builder with quota drop since last progress";
    const record = persist(tracker, now, "warn", reason);
    return { warn: true, stop: false, reason, record };
  }
  const record = persist(
    tracker,
    now,
    idle > 0 ? "idle" : "active",
    idle > 0 ? "No approved file change" : "Watching approved files",
  );
  return { warn: false, stop: false, reason: record.reason, record };
}

export function finishProgress(
  tracker: ProgressTracker,
  now: number,
  interrupted?: string,
): ProgressRecord {
  try {
    sampleProgress(tracker, now, null);
  } catch {
    /* Exit telemetry must not hide the provider result. */
  }
  const state = interrupted ? "stop" : "exit";
  const reason = interrupted ?? "Builder call finished";
  return persist(tracker, now, state, reason);
}
