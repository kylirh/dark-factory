/** One local calendar event for one immutable approval. No shell or polling. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  ProviderError,
  outcomes,
  isProvider,
  PROVIDERS,
  type Provider,
} from "./agents.mts";
import { balance, spendHold, QuotaSkip } from "./quota.mts";
import { VerificationError } from "./queue.mts";
import type { RouteRestrictions } from "./routing.mts";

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

interface Batch {
  ids: string[];
  at: number;
  hashes: string[];
  model?: string;
  tokenLimit?: number;
  quotaBudget?: boolean;
  resilient?: boolean;
  exclude?: Provider[];
  mergeLowRisk?: boolean;
}

const PROVIDER_BIN: Record<Provider, string> = {
  codex: "codex",
  claude: "claude",
  gemini: "agy",
  grok: "grok",
};

function readUsage(folder: string): {
  entries: { provider: Provider; tokens: number }[];
  total: number;
  unknown: boolean;
  label: string;
} {
  const file = join(folder, "usage.log");
  if (!existsSync(file))
    return { entries: [], total: 0, unknown: true, label: "unknown" };
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length)
    return { entries: [], total: 0, unknown: true, label: "unknown" };
  const entries: { provider: Provider; tokens: number }[] = [];
  let total = 0;
  let unknown = false;
  for (const line of lines) {
    const match = line.match(
      /^([a-z]+)\s+\S+\s+\S+\s+\S+\s+tokens\s+([0-9,]+|unknown)\s+exit\s+/i,
    );
    if (!match || !isProvider(match[1]) || match[2] === "unknown") {
      unknown = true;
      continue;
    }
    const tokens = Number(match[2].replaceAll(",", ""));
    if (!Number.isFinite(tokens)) {
      unknown = true;
      continue;
    }
    entries.push({ provider: match[1], tokens });
    total += tokens;
  }
  return {
    entries,
    total,
    unknown,
    label: unknown ? "unknown" : String(total),
  };
}

function oneLine(value: unknown): string {
  return String(value).replace(/\s+/g, " ").trim();
}

/** Called under the factory lock. Only explicitly named approvals may run. */
export async function overnight(
  root: string,
  command: string,
  id: string,
  args: string[],
  run: (dir: string, restrictions?: RouteRestrictions) => Promise<void>,
): Promise<void> {
  const dir = join(root, id),
    manifest = join(dir, "batch.json"),
    report = join(dir, "morning.md");
  const arming = command === "schedule";
  let batch: Batch;
  if (arming) {
    if (args.at(-1) !== "--run-included")
      throw Error("Confirm included usage with --run-included.");
    const at = startTime(args[0]);
    const extraIds: string[] = [];
    const excludedSet = new Set<Provider>();
    let resilient = false;
    let mergeLowRisk = false;
    let tokenLimit = 50000;
    let sawTokens = false;
    for (const arg of args.slice(1, -1)) {
      if (arg === "--resilient") {
        resilient = true;
      } else if (arg === "--merge-low-risk") {
        mergeLowRisk = true;
      } else if (arg.startsWith("--exclude=")) {
        const raw = arg.slice("--exclude=".length);
        const names = raw.split(",");
        if (!raw || names.some((name) => !isProvider(name)))
          throw Error(
            "Invalid excluded provider. Choose codex, claude, gemini or grok.",
          );
        for (const name of names) excludedSet.add(name as Provider);
      } else if (arg.startsWith("--tokens=")) {
        if (sawTokens) throw Error("Specify --tokens=N at most once.");
        sawTokens = true;
        const raw = arg.slice("--tokens=".length);
        tokenLimit = /^\d+$/.test(raw) ? Number(raw) : NaN;
      } else if (arg.startsWith("--")) {
        throw Error("Unknown schedule flag: " + arg);
      } else {
        extraIds.push(arg);
      }
    }
    const exclude = PROVIDERS.filter((provider) => excludedSet.has(provider));
    batch = {
      ids: [id, ...extraIds],
      at,
      hashes: [],
      ...(resilient && !sawTokens ? { quotaBudget: true } : { tokenLimit }),
      ...(resilient ? { resilient: true } : {}),
      ...(mergeLowRisk ? { mergeLowRisk: true } : {}),
      ...(exclude.length ? { exclude } : {}),
    };
  } else {
    batch = JSON.parse(readFileSync(manifest, "utf8"));
  }
  const { ids, at, tokenLimit = 50000 } = batch;
  if (batch.resilient !== undefined && typeof batch.resilient !== "boolean")
    throw Error("Invalid resilient setting in schedule.");
  const resilient = Boolean(batch.resilient);
  if (
    batch.mergeLowRisk !== undefined &&
    typeof batch.mergeLowRisk !== "boolean"
  )
    throw Error("Invalid mergeLowRisk setting in schedule.");
  const mergeLowRisk = Boolean(batch.mergeLowRisk);
  const exclude: Provider[] = batch.exclude ?? [];
  if (
    !Array.isArray(exclude) ||
    exclude.some((p) => typeof p !== "string" || !isProvider(p))
  )
    throw Error("Invalid excluded provider in schedule.");
  if (
    !Number.isSafeInteger(tokenLimit) ||
    tokenLimit < 1 ||
    tokenLimit > 125000
  )
    throw Error("Choose a token threshold from 1 to 125000.");
  const adaptive = batch.quotaBudget === true;
  if (adaptive && (!resilient || batch.tokenLimit !== undefined))
    throw Error("Conflicting batch budgets.");
  const limitLabel = adaptive
    ? "Live quota"
    : tokenLimit.toLocaleString("en-US");
  const stamp = digest(batch);
  if (
    ids[0] !== id ||
    ids.length > 10 ||
    new Set(ids).size !== ids.length ||
    ids.some((key) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(key))
  )
    throw Error("Choose one to ten distinct job IDs.");
  if (command === "fire" && args[0] !== stamp) throw Error("Schedule changed.");
  const jobs = ids.map((key) => {
    const folder = join(root, key),
      file = join(folder, "job.json");
    const job = JSON.parse(readFileSync(file, "utf8"));
    const write = (status: string) => {
      job.status = status;
      writeFileSync(file, JSON.stringify(job, null, 2));
    };
    return { key, folder, file, job, write };
  });
  if (arming) {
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
    }
    for (const provider of PROVIDERS) {
      if (exclude.includes(provider)) continue;
      const bin = PROVIDER_BIN[provider];
      try {
        execFileSync("which", [bin], { stdio: "ignore" });
        bins.add(bin);
      } catch {}
    }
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
      adaptive
        ? "per provider"
        : resilient
          ? "per-provider token threshold"
          : "token threshold",
    );
    return;
  }
  const notes = [
    "# Overnight results",
    new Date().toString(),
    (adaptive
      ? "Mode resilient · Live quota per provider"
      : resilient
        ? "Mode resilient · Per-provider token threshold " + limitLabel
        : "Token threshold " + limitLabel) +
      (exclude.length ? " · excluded: " + exclude.join(", ") : "") +
      (mergeLowRisk ? " · merge-low-risk" : ""),
  ];
  const providerTokens: Partial<Record<Provider, number>> = {};
  const holds = new Set<string>(
    exclude.map((provider) => provider + ": Excluded for this batch"),
  );
  const reviewNeeds: string[] = [];
  const deliver: { folder: string; key: string; line: number }[] = [];
  let total = 0,
    stop = cancel
      ? "Cancelled"
      : Date.now() >= at + startWindowMs
        ? "Missed start window"
        : "";
  const paused: Partial<Record<Provider, string>> = {};
  const currentRestrictions = (): RouteRestrictions | undefined => {
    const blocked: Partial<Record<Provider, string>> = { ...paused };
    for (const provider of exclude)
      blocked[provider] = "Excluded for this batch";
    if (resilient && !adaptive) {
      for (const provider of PROVIDERS) {
        if (blocked[provider]) continue;
        const used = providerTokens[provider] ?? 0;
        if (used >= tokenLimit) {
          const msg = `Batch provider token threshold reached (${used.toLocaleString("en-US")}/${limitLabel})`;
          blocked[provider] = msg;
          holds.add(provider + ": " + msg);
        }
      }
    }
    return Object.keys(blocked).length ? { exclude: blocked } : undefined;
  };
  const publish = () => {
    const providerLines = PROVIDERS.flatMap((provider) => {
      const used = providerTokens[provider] ?? 0;
      const isExcluded = exclude.includes(provider);
      const isRetired =
        resilient && !adaptive && !isExcluded && used >= tokenLimit;
      if (!used && !isExcluded) return [];
      const tag = isExcluded
        ? " (excluded)"
        : isRetired
          ? " (threshold reached)"
          : "";
      return [`- ${provider}: ${used} tokens${tag}`];
    });
    const sections = [
      ...notes,
      "Known tokens " + total,
      ...(providerLines.length
        ? ["## Tokens per provider\n" + providerLines.join("\n")]
        : []),
      ...(holds.size
        ? ["## Holds\n" + [...holds].map((h) => "- " + h).join("\n")]
        : []),
      ...(reviewNeeds.length
        ? ["## Review needs\n" + reviewNeeds.map((r) => "- " + r).join("\n")]
        : []),
      stop || "Complete",
    ];
    writeFileSync(report, sections.join("\n\n") + "\n");
  };
  try {
    removeSchedule(dir, stamp, cancel);
    if (!stop) {
      if (
        jobs.some(({ job }, i) => digest(job) !== batch.hashes[i]) ||
        (batch.model && batch.model !== process.env.FACTORY_GEMINI_MODEL)
      )
        throw Error("Scheduled approval changed.");
    }
    for (let i = 0; i < jobs.length; i++) {
      const { key, folder, file } = jobs[i];
      if (stop) break;
      const current = JSON.parse(readFileSync(file, "utf8"));
      if (existsSync(join(folder, "calls.jsonl"))) {
        stop =
          "Job " +
          key +
          " already started. Stopping to avoid duplicate execution.";
        break;
      }
      if (digest(current) !== batch.hashes[i])
        throw Error("Scheduled approval changed.");
      if (current.status !== "scheduled" || current.batch !== id) {
        stop =
          "Job " +
          key +
          " already started. Stopping to avoid duplicate execution.";
        break;
      }
      const start = Date.now();
      const restrictions = currentRestrictions();
      current.status = "running";
      writeFileSync(file, JSON.stringify(current, null, 2));
      let jobError: unknown;
      try {
        await run(folder, restrictions);
      } catch (e) {
        if (
          e instanceof QuotaSkip &&
          !existsSync(join(folder, "calls.jsonl"))
        ) {
          const routingFile = join(folder, "routing.json");
          if (existsSync(routingFile)) {
            const decision = JSON.parse(readFileSync(routingFile, "utf8"));
            for (const item of decision.excluded ?? []) holds.add(item);
          }
          holds.add(oneLine(e.message));
          notes.push(
            `- [${key}](../${key}/report.md) · skipped · ${oneLine(e.message)}`,
          );
          reviewNeeds.push(`${key}: skipped (${oneLine(e.message)})`);
          publish();
          continue;
        }
        jobError = e;
      }
      const ranProvider = existsSync(join(folder, "calls.jsonl"));
      const usageInfo = ranProvider ? readUsage(folder) : undefined;
      if (usageInfo) {
        for (const entry of usageInfo.entries) {
          total += entry.tokens;
          providerTokens[entry.provider] =
            (providerTokens[entry.provider] ?? 0) + entry.tokens;
          if (
            resilient &&
            !adaptive &&
            providerTokens[entry.provider]! >= tokenLimit
          ) {
            const used = providerTokens[entry.provider]!;
            holds.add(
              `${entry.provider}: Batch provider token threshold reached (${used.toLocaleString("en-US")}/${limitLabel})`,
            );
          }
        }
      }
      const result = JSON.parse(readFileSync(file, "utf8")).status;
      const routingFile = join(folder, "routing.json");
      const decision = existsSync(routingFile)
        ? JSON.parse(readFileSync(routingFile, "utf8"))
        : undefined;
      for (const item of decision?.excluded ?? []) holds.add(item);
      const choice = decision?.selected;
      const tokenText = ranProvider ? (usageInfo?.label ?? "unknown") : "0";
      // Scheduled jobs have exactly one builder and no correction or review.
      const isolatedCall =
        adaptive && ranProvider && choice && isProvider(choice.provider);
      if (isolatedCall) {
        const provider: Provider = choice.provider;
        const before = JSON.parse(
          readFileSync(join(folder, "quota.jsonl"), "utf8").trim(),
        );
        if (before.role !== provider || !before.remaining)
          throw Error("Quota record mismatch.");
        const measured = outcomes(folder).find(
          (c) => c.role === provider && c.mode === "build" && c.start >= start,
        );
        const after = measured ? measured.after : await balance(provider);
        const hold =
          spendHold(before.remaining, after) ??
          (jobError instanceof ProviderError
            ? "Provider call failed"
            : !usageInfo || usageInfo.unknown
              ? "Usage unavailable"
              : undefined);
        writeFileSync(
          join(folder, "quota-after.json"),
          JSON.stringify({ provider, after, hold }) + "\n",
        );
        if (hold) {
          paused[provider] = hold;
          holds.add(provider + ": " + hold);
        }
      }
      if (jobError) {
        const isolated =
          (isolatedCall &&
            (jobError instanceof ProviderError ||
              jobError instanceof VerificationError)) ||
          (resilient &&
            jobError instanceof VerificationError &&
            Boolean(usageInfo) &&
            !usageInfo!.unknown);
        if (!isolated) {
          stop =
            usageInfo?.unknown && jobError instanceof VerificationError
              ? "Usage unavailable after verification failure. No further jobs."
              : String(jobError);
        }
      }
      if (
        !stop &&
        !isolatedCall &&
        ranProvider &&
        (!usageInfo || usageInfo.unknown)
      )
        stop = "Usage unavailable. No further jobs.";
      if (!stop && !resilient && total >= tokenLimit)
        stop = limitLabel + " token threshold reached.";
      // Keep main fixed until every reviewed builder has checked its base.
      const eligible = Boolean(
        mergeLowRisk &&
          !stop &&
          !jobError &&
          result === "ready-for-inspection" &&
          usageInfo &&
          !usageInfo.unknown,
      );
      if (eligible) deliver.push({ folder, key, line: notes.length });
      const elapsed = Math.round((Date.now() - start) / 1000);
      const suffix = jobError
        ? " · " + oneLine(jobError)
        : result === "review-required"
          ? " · needs review"
          : "";
      notes.push(
        choice
          ? `- [${key}](../${key}/report.md) · ${choice.provider} ${choice.model} · ${result} · ${tokenText} tokens · ${elapsed}s${suffix}`
          : `- [${key}](../${key}/report.md) · ${result} · ${tokenText} tokens · ${elapsed}s${suffix}`,
      );
      if (result === "review-required")
        reviewNeeds.push(`${key}: review-required (sensitive files changed)`);
      else if (result === "blocked" || jobError)
        reviewNeeds.push(
          `${key}: ${result}${jobError ? " (" + oneLine(jobError) + ")" : ""}`,
        );
      else if (result === "ready-for-inspection" && !eligible)
        reviewNeeds.push(
          key + ": ready-for-inspection (inspect diff before apply)",
        );
      publish();
    }
  } catch (e) {
    stop = String(e);
  } finally {
    for (let i = 0; i < jobs.length; i++) {
      const { file, key } = jobs[i];
      if (!existsSync(file)) continue;
      let current: Record<string, unknown>;
      try {
        current = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (
        current.status !== "scheduled" ||
        current.batch !== id ||
        digest(current) !== batch.hashes[i]
      )
        continue;
      delete current.at;
      delete current.batch;
      if (resilient) {
        current.status = "queued";
        writeFileSync(file, JSON.stringify(current, null, 2));
        notes.push("- " + key + " queued (unstarted)");
        reviewNeeds.push(`${key}: queued (unstarted after batch stop)`);
      } else {
        delete current.approval;
        current.status = "prepared";
        writeFileSync(file, JSON.stringify(current, null, 2));
        notes.push("- " + key + " skipped");
      }
    }
    const merged: string[] = [];
    for (const { folder, key, line } of deliver) {
      let result: string;
      try {
        const { integrate } = await import("./integrate.mts");
        result =
          oneLine(integrate(folder)) || "Review hold: empty integration result";
      } catch (e) {
        result = "Review hold: integration failed (" + oneLine(e) + ")";
      }
      writeFileSync(join(folder, "integration-result.txt"), result + "\n");
      notes[line] += " · " + result;
      if (
        result.startsWith("Integrated ") &&
        existsSync(join(folder, "merged.json"))
      ) {
        const { url } = JSON.parse(
          readFileSync(join(folder, "merged.json"), "utf8"),
        );
        notes[line] = notes[line].replace("../" + key + "/report.md", url);
        merged.push(folder);
      } else reviewNeeds.push(key + ": " + result);
      publish();
    }
    publish();
    // Preserve mixed batch reports beside remaining work.
    if (merged.includes(dir)) {
      const keep = jobs.find(
        (j) => !merged.includes(j.folder) && existsSync(j.file),
      );
      if (keep) {
        for (const name of ["batch.json", "morning.md"])
          writeFileSync(
            join(keep.folder, name),
            readFileSync(join(dir, name)),
            { flag: "wx" },
          );
        for (const j of jobs)
          if (!merged.includes(j.folder) && existsSync(j.file)) {
            const state = JSON.parse(readFileSync(j.file, "utf8"));
            if (state.batch === id)
              writeFileSync(
                j.file,
                JSON.stringify({ ...state, batch: keep.key }, null, 2),
              );
          }
      }
    }
    for (const folder of merged) {
      try {
        const { retire } = await import("./retire.mts");
        retire(folder);
      } catch (e) {
        console.error("Cleanup held", folder, String(e));
      }
    }
  }
  if (stop && !cancel) throw Error(stop);
}
