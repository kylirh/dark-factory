#!/usr/bin/env node
/** Read only small local run records. No provider or network calls. */
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { receipts } from "./receipts.mts";
import { balances } from "./quota.mts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function briefing(root: string, ack?: string): string {
  const cursor = join(root, ".briefed");
  const since = existsSync(cursor) ? Number(readFileSync(cursor, "utf8")) : 0;
  if (ack) {
    const end = Number(ack);
    if (!Number.isSafeInteger(end) || end < since || end > Date.now())
      throw Error("Invalid briefing checkpoint");
    writeFileSync(cursor + ".tmp", String(end));
    renameSync(cursor + ".tmp", cursor);
    return "";
  }
  let through = since;
  const jobs = [];
  const batchIds = new Set<string>();
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    const read = (name: string) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
    const jobText = read("job.json");
    if (!jobText) continue;
    const job = JSON.parse(jobText);
    if (
      ["running", "checking"].includes(job.status) &&
      existsSync(join(root, ".checking"))
    )
      return "";
    const calls = read("calls.jsonl")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      })
      .filter((c) => c.start > since && c.mode !== "review");
    if (!calls.length) continue;
    const usage = read("usage.log")
      .split("\n")
      .filter((line) =>
        calls.some((c) => line.split(" ").includes(String(c.start))),
      );
    through = Math.max(through, ...calls.map((c) => c.start));
    const report = read("report.md");
    const batch = job.batch ? join(root, job.batch, "morning.md") : undefined;
    if (job.batch) batchIds.add(job.batch);
    const routing = read("routing.json");
    const decision = routing ? JSON.parse(routing) : undefined;
    const integration = read("integration-result.txt").trim();
    jobs.push({
      id,
      issue: job.issue,
      status: job.status,
      goal: job.goal.slice(0, 180),
      routing: decision?.selected,
      rationale: decision?.rationale,
      ...(decision?.excluded?.length ? { excluded: decision.excluded } : {}),
      usage,
      files: report.match(/^Files (.*)$/m)?.[1],
      result: report.split("\n")[0],
      ...(integration ? { integration } : {}),
      report: report ? join(dir, "report.md") : undefined,
      batch,
    });
  }
  for (const r of receipts(root)) {
    const starts = r.starts.filter(
      (start) => start > since && start <= Date.now(),
    );
    if (!starts.length) continue;
    through = Math.max(through, ...starts);
    jobs.push({
      id: r.id,
      issue: r.issue,
      status: "integrated",
      goal: r.goal,
      routing: { provider: r.provider, model: r.model },
      rationale: r.rationale,
      usage: r.usage.filter((line) =>
        starts.some((n) => line.split(" ").includes(String(n))),
      ),
      result: "Verified PR merge",
      integration:
        "Integrated " + r.id + " (" + r.commit + ", confirmed on origin/main).",
      report: r.url,
    });
  }
  if (!jobs.length) return "";
  const batches = [];
  for (const batchId of batchIds) {
    const manifestPath = join(root, batchId, "batch.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const morningPath = join(root, batchId, "morning.md");
    const skipped = [];
    const blocked = [];
    const unstarted = [];
    for (const memberId of manifest.ids ?? []) {
      const mDir = join(root, memberId);
      const mJobPath = join(mDir, "job.json");
      if (!existsSync(mJobPath)) continue;
      const mJob = JSON.parse(readFileSync(mJobPath, "utf8"));
      const mReport = existsSync(join(mDir, "report.md"))
        ? readFileSync(join(mDir, "report.md"), "utf8").split("\n")[0]
        : undefined;
      const mRouting = existsSync(join(mDir, "routing.json"))
        ? JSON.parse(readFileSync(join(mDir, "routing.json"), "utf8"))
        : undefined;
      if (mJob.status === "skipped") {
        skipped.push({
          id: memberId,
          result: mReport,
          excluded: mRouting?.excluded,
        });
      } else if (mJob.status === "blocked") {
        blocked.push({
          id: memberId,
          result: mReport,
          excluded: mRouting?.excluded,
        });
      } else if (["queued", "prepared"].includes(mJob.status)) {
        unstarted.push({ id: memberId, status: mJob.status });
      }
    }
    if (skipped.length || blocked.length || unstarted.length) {
      batches.push({
        id: batchId,
        resilient: Boolean(manifest.resilient),
        ...(manifest.exclude?.length ? { exclude: manifest.exclude } : {}),
        ...(manifest.quotaBudget
          ? { quotaBudget: true }
          : { tokenLimit: manifest.tokenLimit ?? 50000 }),
        morning: existsSync(morningPath) ? morningPath : undefined,
        ...(skipped.length ? { skipped } : {}),
        ...(blocked.length ? { blocked } : {}),
        ...(unstarted.length ? { unstarted } : {}),
      });
    }
  }
  return JSON.stringify({
    through,
    jobs,
    ...(batches.length ? { batches } : {}),
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = briefing(join(import.meta.dirname, "runs"), process.argv[2]);
  if (result) {
    const remainingPercent = await balances();
    try {
      const { writeJson } = await import("./lock.mts");
      writeJson(join(import.meta.dirname, "runs", "public-balances.json"), {
        at: Date.now(),
        values: remainingPercent,
      });
    } catch {
      /* A missing dashboard cache cannot block the morning briefing. */
    }
    console.log(
      JSON.stringify({
        ...JSON.parse(result),
        remainingPercent,
      }),
    );
  }
}
