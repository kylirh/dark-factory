/** Build a bounded public projection. Never serialize raw job records or free-form diagnostics. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  collectDashboardData,
  PROVIDERS,
  type DashboardOptions,
} from "./dashboard.mts";
const titles = new Map(
  Object.entries({
    "plane-audit-73": "Inactive world audit",
    "regions-plan-56": "Seeded surface regions",
    "regions-56": "Connected surface regions",
    "guide-31": "Replayable controls guide",
    "pool-20": "Renderer performance counters",
    "callout-83": "Speech and reaction motion",
    "refine-48-3ba2a7f2": "Atmospheric lighting",
    "targeting-30": "Tool targeting previews",
    "story-86": "Future 1992 story outline",
    "threshold-36": "Critical health warnings",
    "quotes-53": "Contextual dialogue",
    "release-29": "Input release handling",
    "corner-50": "Rendering at world seams",
    "hints-31": "First play hints",
    "masks-64": "Asset mask validation",
    "decisions-25": "Actor decision summaries",
    "seven-progress": "Builder progress tracking",
    "seven-backlog": "Backlog management",
    "seven-dashboard": "Local dashboard",
    "eight-refine": "Automatic issue refinement",
    "ten-resources": "Subscription routing",
  }),
);
function read(file: string) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
function num(n: unknown, max = Number.MAX_SAFE_INTEGER) {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= max
    ? Math.floor(n)
    : 0;
}
function pct(n: unknown) {
  return typeof n === "number" && n >= 0 && n <= 100
    ? Math.round(n * 10) / 10
    : -1;
}
function model(name: string | null) {
  return name &&
    /^(?:gpt-[0-9.]+(?:-(?:sol|mini|astra|luna|codex))?|grok-[0-9.]+(?:-fast)?|sonnet|haiku|opus|gemini-[0-9.]+-(?:neon|carbon)-(?:high|medium|low))$/.test(
      name,
    ) &&
    name.length <= 40
    ? name
    : "";
}
export function snapshotForWeb(options: DashboardOptions = {}) {
  const runs = resolve(options.runsDir ?? join(import.meta.dirname, "runs"));
  const war = resolve(
    options.trustedRepo ?? join(import.meta.dirname, "../dark-war"),
  );
  const data = collectDashboardData({
    ...options,
    runsDir: runs,
    trustedRepo: war,
  });
  const fresh = read(join(runs, "public-balances.json"));
  const providers = Object.fromEntries(
    PROVIDERS.map((p) => {
      const b = data.balances[p],
        u = data.usage[p];
      const latest = num(fresh?.at) > num(b.at);
      const value = latest ? fresh?.values?.[p] : b;
      return [
        p,
        {
          weekly: pct(value?.weekly),
          fiveHour: pct(value?.fiveHour),
          at: num(latest ? fresh.at : b.at),
          tokens: num(u.tokens),
          calls: num(u.calls),
          partial: u.unknown,
          held: !!value?.hold,
        },
      ];
    }),
  );
  const jobs = data.jobs.flatMap((j) => {
    const dir = join(runs, j.id);
    const job = read(join(dir, "job.json"));
    const project =
      job?.source === war
        ? "war"
        : job?.source === import.meta.dirname
          ? "factory"
          : null;
    if (!project) return [];
    const started =
      readFileSafe(join(dir, "calls.jsonl"))
        .split("\n")
        .flatMap((line) => {
          try {
            const c = JSON.parse(line);
            return c.mode === "build" ? [num(c.start)] : [];
          } catch {
            return [];
          }
        })[0] ?? 0;
    for (const line of readFileSafe(join(dir, "outcomes.jsonl")).split("\n")) {
      let out;
      try {
        out = JSON.parse(line);
      } catch {
        continue;
      }
      if (!PROVIDERS.includes(out?.role)) continue;
      const row = providers[out.role],
        at = num(out.start) + num(out.ms);
      if (at > row.at)
        Object.assign(row, {
          at,
          fiveHour: pct(out.after?.fiveHour),
          weekly: pct(out.after?.weekly),
          held: !!out.hold,
        });
    }
    const issue =
      Number(
        j.issue?.url.match(
          project === "war"
            ? /^https:\/\/github.com\/kylirh\/dark-war\/issues\/(\d+)$/
            : /^https:\/\/github.com\/kylirh\/dark-factory\/issues\/(\d+)$/,
        )?.[1],
      ) || 0;
    const title =
      titles.get(j.id) ??
      (project === "war" ? "Dark War" : "Dark Factory") +
        (issue ? " issue " + issue : " task");
    const route = read(join(dir, "routing.json"));
    const status =
      j.category === "queued" && job.status === "scheduled"
        ? "scheduled"
        : j.category;
    const reason =
      j.category === "active" && job.status === "checking"
        ? "checks"
        : j.category === "stale" &&
            j.id === job.batch &&
            readFileSafe(join(dir, "overnight.log")).includes(
              "Stale or dirty checkout.",
            )
          ? "checkout"
          : route?.rationale === "Highest eligible score"
            ? "score"
            : route?.rationale ===
                "Lower recent workload among comparable models"
              ? "balance"
              : "";
    return [
      {
        project,
        issue,
        title,
        status,
        reason,
        at: num(j.updatedAt),
        due: status === "scheduled" ? num(job.at) : 0,
        started: started || num(j.progress?.startedAt),
        changed: num(j.progress?.changed),
        provider: PROVIDERS.find((p) => p === j.provider) ?? "",
        model: model(j.model),
        tokens: num(j.tokens),
        partial: j.usageUnknown,
        sha:
          project === "war" &&
          j.category === "verified-merged" &&
          j.verifiedSha &&
          /^[0-9a-f]{40}$/.test(j.verifiedSha)
            ? j.verifiedSha
            : "",
      },
    ];
  });
  const priority = (s: string) =>
    s === "active"
      ? -1
      : ["scheduled", "queued"].includes(s)
        ? 0
        : [
              "ready",
              "review-hold",
              "blocked",
              "stale",
              "unverified-merge",
              "contradictory",
            ].includes(s)
          ? 1
          : 2;
  jobs.sort((a, b) => priority(a.status) - priority(b.status) || b.at - a.at);
  const next = data.backlog.next
    .slice(0, 5)
    .map((x) => num(x.number))
    .filter(Boolean);
  return {
    version: 1,
    generatedAt: Math.floor(data.generatedAt),
    providers,
    jobs: jobs.slice(0, 50),
    next,
  };
}
function readFileSafe(path: string) {
  try {
    return readFileSync(path, "utf8").slice(-2048);
  } catch {
    return "";
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(snapshotForWeb(), null, 2));
