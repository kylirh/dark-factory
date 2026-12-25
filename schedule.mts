/** One local calendar event for one immutable approval. No shell or polling. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { QuotaSkip } from "./quota.mts";
import { preflight } from "./agents.mts";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, basename } from "node:path";

export function digest(job: unknown): string {
  return createHash("sha256").update(JSON.stringify(job)).digest("hex");
}

export function startTime(input: string): number {
  const date = new Date(input);
  const delay = date.getTime() - Date.now();
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(input) ||
    !Number.isFinite(delay) ||
    delay < 60000 ||
    delay > 86400000 ||
    new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16) !== input
  )
    throw Error(
      "Choose a local time 1 minute to 24 hours ahead (YYYY-MM-DDTHH:mm).",
    );
  return date.getTime();
}

export const startWindowMs = 8 * 3600000;

function service(dir: string, stamp: string) {
  const label =
    "local.dark-factory." + basename(dir) + "." + stamp.slice(0, 12);
  const folder = join(homedir(), "Library", "LaunchAgents");
  return {
    label,
    folder,
    path: join(folder, label + ".plist"),
    domain: "gui/" + process.getuid!(),
  };
}

export function schedule(
  dir: string,
  stamp: string,
  at: number,
  bins: string[],
): void {
  const { label, folder, path, domain } = service(dir, stamp);
  const date = new Date(at);

  const log = join(dir, "overnight.log");
  const config = {
    Label: label,
    ProgramArguments: [
      process.execPath,
      join(import.meta.dirname, "factory.mts"),
      "fire",
      basename(dir),
      stamp,
    ],
    WorkingDirectory: import.meta.dirname,
    EnvironmentVariables: {
      ...(bins.includes("agy")
        ? { FACTORY_GEMINI_MODEL: process.env.FACTORY_GEMINI_MODEL }
        : {}),
      PATH: [
        dirname(process.execPath),
        ...bins.map((bin) =>
          dirname(execFileSync("which", [bin], { encoding: "utf8" }).trim()),
        ),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ].join(":"),
    },
    StandardOutPath: log,
    StandardErrorPath: log,
    RunAtLoad: true,
    StartCalendarInterval: {
      Month: date.getMonth() + 1,
      Day: date.getDate(),
      Hour: date.getHours(),
      Minute: date.getMinutes(),
    },
  };
  const xml = execFileSync(
    "plutil",
    ["-convert", "xml1", "-o", "-", "--", "-"],
    { input: JSON.stringify(config) },
  );
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, xml, { flag: "wx", mode: 0o600 });
  try {
    execFileSync("launchctl", ["bootstrap", domain, path]);
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
}

/** A running service cannot boot itself out until the worker finishes. */
export function removeSchedule(
  dir: string,
  stamp: string,
  cancel: boolean,
): void {
  const { label, path, domain } = service(dir, stamp);
  unlinkSync(path);
  if (cancel) execFileSync("launchctl", ["bootout", domain + "/" + label]);
}

/** Called under the factory lock. Only explicitly named approvals may run. */
export async function overnight(
  root: string,
  command: string,
  id: string,
  args: string[],
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = join(root, id),
    manifest = join(dir, "batch.json"),
    report = join(dir, "morning.md");
  const arming = command === "schedule";
  const custom = arming && args.at(-2)?.startsWith("--tokens=");
  const batch: {
    ids: string[];
    at: number;
    hashes: string[];
    model?: string;
    tokenLimit?: number;
  } = arming
    ? {
        ids: [id, ...args.slice(1, custom ? -2 : -1)],
        at: startTime(args[0]),
        hashes: [],
        tokenLimit: custom
          ? Number(args.at(-2)?.slice("--tokens=".length))
          : 50000,
      }
    : JSON.parse(readFileSync(manifest, "utf8"));
  const { ids, at, tokenLimit = 50000 } = batch;
  if (
    !Number.isSafeInteger(tokenLimit) ||
    tokenLimit < 1 ||
    tokenLimit > 125000
  )
    throw Error("Choose a token threshold from 1 to 125000.");
  const limitLabel = tokenLimit.toLocaleString("en-US");
  const stamp = digest(batch);
  if (
    ids[0] !== id ||
    ids.length > 5 ||
    new Set(ids).size !== ids.length ||
    ids.some((key) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(key))
  )
    throw Error("Choose one to five distinct job IDs.");
  if (command === "fire" && args[0] !== stamp) throw Error("Schedule changed.");
  const jobs = ids.map((key) => {
    const folder = join(root, key),
      file = join(folder, "job.json");
    const job = JSON.parse(readFileSync(file, "utf8"));
    const write = (status: string) => {
      job.status = status;
      writeFileSync(file, JSON.stringify(job, null, 2));
    };
    return { key, folder, job, write };
  });
  if (arming) {
    if (args.at(-1) !== "--run-included")
      throw Error("Confirm included usage with --run-included.");
    const bins = new Set<string>();
    for (const { job, folder } of jobs) {
      const a = job.approval;
      if (
        job.status !== "queued" ||
        !a ||
        a.fix ||
        a.review ||
        a.reviewer ||
        a.paths.some((p: string) => p.includes("*")) ||
        a.brief !== readFileSync(join(folder, "brief.md"), "utf8") ||
        existsSync(join(folder, "calls.jsonl"))
      )
        throw Error(
          "Use fresh, queued, exact-file jobs without review or correction.",
        );
      bins.add(preflight(folder, a.builder));
    }
    if (bins.has("agy")) batch.model = process.env.FACTORY_GEMINI_MODEL;
    try {
      for (const { job, write } of jobs) {
        job.at = at;
        job.batch = id;
        write("scheduled");
        batch.hashes.push(digest(job));
      }
      writeFileSync(manifest, JSON.stringify(batch, null, 2));
      schedule(dir, digest(batch), at, [...bins]);
    } catch (e) {
      for (const { job, write } of jobs) {
        delete job.at;
        delete job.batch;
        write("queued");
      }
      throw e;
    }
    console.log(ids.join(", "), "scheduled", new Date(at).toString());
    return;
  }
  if (jobs.some(({ job }) => job.status !== "scheduled" || job.batch !== id))
    throw Error("Schedule already consumed.");
  const cancel = command === "cancel";
  if (!cancel && Date.now() < at) {
    console.log(
      id,
      "waiting until",
      new Date(at).toString(),
      limitLabel,
      "token threshold",
    );
    return;
  }
  const notes = [
    "# Overnight results",
    new Date().toString(),
    "Token threshold " + limitLabel,
  ];
  let total = 0,
    stop = cancel
      ? "Cancelled"
      : Date.now() >= at + startWindowMs
        ? "Missed start window"
        : "";
  const publish = () =>
    writeFileSync(
      report,
      [...notes, "Known tokens " + total, stop || "Complete"].join("\n\n") +
        "\n",
    );
  try {
    removeSchedule(dir, stamp, cancel);
    if (!stop) {
      if (
        jobs.some(({ job }, i) => digest(job) !== batch.hashes[i]) ||
        (batch.model && batch.model !== process.env.FACTORY_GEMINI_MODEL)
      )
        throw Error("Scheduled approval changed.");
      for (const { folder, job } of jobs)
        preflight(folder, job.approval.builder);
    }
    for (const { key, folder, job, write } of jobs) {
      if (stop) break;
      const start = Date.now();
      write("running");
      try {
        await run(folder);
      } catch (e) {
        if (
          e instanceof QuotaSkip &&
          !existsSync(join(folder, "calls.jsonl"))
        ) {
          notes.push(`- [${key}](../${key}/report.md) · ${e.message}`);
          publish();
          continue;
        }
        stop = String(e);
      }
      const usage = join(folder, "usage.log");
      const tokens = existsSync(usage)
        ? readFileSync(usage, "utf8").match(/ tokens ([0-9,]+) exit /)?.[1]
        : undefined;
      if (tokens) total += Number(tokens.replaceAll(",", ""));
      const result = JSON.parse(
        readFileSync(join(folder, "job.json"), "utf8"),
      ).status;
      notes.push(
        `- [${key}](../${key}/report.md) · ${job.approval.builder} · ${result} · ${tokens ?? "unknown"} tokens · ${Math.round((Date.now() - start) / 1000)}s`,
      );
      if (!stop && !tokens) stop = "Usage unavailable. No further jobs.";
      if (!stop && total >= tokenLimit)
        stop = limitLabel + " token threshold reached.";
      publish();
    }
  } catch (e) {
    stop = String(e);
  } finally {
    for (const { job, key, write } of jobs) {
      if (job.status !== "scheduled") continue;
      delete job.at;
      delete job.batch;
      delete job.approval;
      write("prepared");
      notes.push("- " + key + " skipped");
    }
    publish();
  }
  if (stop && !cancel) throw Error(stop);
}
