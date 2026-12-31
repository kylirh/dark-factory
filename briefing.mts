#!/usr/bin/env node
/** Read only small local run records. No provider or network calls. */
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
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
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    const read = (name: string) =>
      existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "";
    const jobText = read("job.json");
    if (!jobText) continue;
    const job = JSON.parse(jobText);
    const calls = read("calls.jsonl")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((c) => c.start > since && c.mode !== "review");
    if (!calls.length) continue;
    if (
      ["running", "checking"].includes(job.status) &&
      existsSync(join(root, ".checking"))
    )
      return "";
    const usage = read("usage.log")
      .split("\n")
      .filter((line) =>
        calls.some((c) => line.split(" ").includes(String(c.start))),
      );
    through = Math.max(through, ...calls.map((c) => c.start));
    const report = read("report.md");
    const batch = job.batch ? join(root, job.batch, "morning.md") : undefined;
    const routing = read("routing.json");
    const decision = routing ? JSON.parse(routing) : undefined;
    jobs.push({
      id,
      issue: job.issue,
      status: job.status,
      goal: job.goal.slice(0, 180),
      routing: decision?.selected,
      rationale: decision?.rationale,
      usage,
      files: report.match(/^Files (.*)$/m)?.[1],
      result: report.split("\n")[0],
      report: report ? join(dir, "report.md") : undefined,
      batch,
    });
  }
  return jobs.length ? JSON.stringify({ through, jobs }) : "";
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = briefing(join(import.meta.dirname, "runs"), process.argv[2]);
  if (result)
    console.log(
      JSON.stringify({
        ...JSON.parse(result),
        remainingPercent: await balances(),
      }),
    );
}
