/** Read subscription limits without submitting prompts. Never store CLI output. */
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Provider } from "./agents.mts";

export type Balance = {
  fiveHour: number | null;
  weekly: number;
  hold?: string;
  weeklyResetAt?: number;
  fiveHourResetAt?: number;
};
export type QuotaCost = {
  weekly?: number;
  fiveHour?: number;
  excluded?: string;
};
export class QuotaSkip extends Error {}

const FIVE_HOUR_MS = 18_000_000;
const WEEKLY_MS = 604_800_000;

function validReset(
  ms: number,
  maxMs: number,
  now: number,
): number | undefined {
  return Number.isFinite(ms) && ms > now && ms <= now + maxMs + 300_000
    ? ms
    : undefined;
}

function attachResets(
  b: Balance,
  fiveHourResetAt?: number,
  weeklyResetAt?: number,
): Balance {
  if (fiveHourResetAt !== undefined) b.fiveHourResetAt = fiveHourResetAt;
  if (weeklyResetAt !== undefined) b.weeklyResetAt = weeklyResetAt;
  return b;
}

function percent(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100)
    throw Error("Invalid quota");
  return n;
}

export function parseBalance(
  role: Provider,
  raw: string,
  allowGrokPremium = false,
  now = Date.now(),
): Balance {
  if (role === "claude") {
    const text = stripVTControlCharacters(raw).replace(/\s/g, "").toLowerCase();
    const used = (label: string) => {
      const matches = Array.from(
        text.matchAll(new RegExp(label + "[^%]{0,100}?(\\d{1,3})%used", "g")),
        (m) => percent(Number(m[1])),
      );
      if (!matches.length) throw Error("Missing Claude limit");
      return Math.max(...matches);
    };
    if (
      /failedto(load|fetch)|couldnotload|errorfetching|refreshingusage|loadingusagedata/.test(
        text,
      )
    )
      throw Error("Usage failed");
    const result: Balance = {
      fiveHour: 100 - used("currentsession"),
      weekly: 100 - used("currentweek\\(allmodels\\)"),
    };
    if (
      !text.includes("usagecreditsareoff") ||
      /creditsare(on|enabled)/.test(text)
    )
      result.hold = "Claude usage credits not confirmed off";
    return result;
  }
  const data = JSON.parse(raw);
  if (role === "grok") {
    const resetsAt =
      typeof data.resetsAt === "string" ? Date.parse(data.resetsAt) : NaN;
    if (
      data.status !== "ok" ||
      data.period !== "weekly" ||
      !data.plan ||
      data.partialFailure != null ||
      !(resetsAt > now)
    )
      throw Error("Invalid or stale Grok usage");
    const result: Balance = {
      fiveHour: null,
      weekly: 100 - percent(data.usedPercent),
    };
    const billing = data.payAsYouGo;
    // A local exception for included first-party usage only. Unlimited is not a spending cap.
    if (
      allowGrokPremium &&
      data.plan === "Premium" &&
      billing?.mode === "unlimited" &&
      billing.usedCents === 0
    ) {
      if (result.weekly <= 45)
        result.hold = "Grok 45% weekly safety reserve reached";
    } else if (billing?.mode !== "disabled")
      result.hold = "Grok pay-as-you-go not confirmed disabled";
    return attachResets(
      result,
      undefined,
      validReset(resetsAt, WEEKLY_MS, now),
    );
  }
  if (role === "gemini") {
    const buckets = data.command.data.groups.find(
      (g: { name: string }) => g.name === "Gemini Models",
    ).buckets;
    const bucket = (id: string) =>
      buckets.find((b: { id: string }) => b.id === id);
    const remaining = (id: string) => {
      const n = bucket(id)?.remaining_fraction;
      if (typeof n !== "number") throw Error("Missing Gemini limit");
      return percent(n * 100);
    };
    const resetOf = (id: string, maxMs: number) => {
      const t = bucket(id)?.reset_time;
      return typeof t === "string"
        ? validReset(Date.parse(t), maxMs, now)
        : undefined;
    };
    return attachResets(
      { fiveHour: remaining("gemini-5h"), weekly: remaining("gemini-weekly") },
      resetOf("gemini-5h", FIVE_HOUR_MS),
      resetOf("gemini-weekly", WEEKLY_MS),
    );
  }
  const limit = data.result.rateLimits;
  if (
    limit.limitId !== "codex" ||
    limit.primary.windowDurationMins !== 300 ||
    limit.secondary.windowDurationMins !== 10080
  )
    throw Error("Unexpected Codex windows");
  const result: Balance = {
    fiveHour: 100 - percent(limit.primary.usedPercent),
    weekly: 100 - percent(limit.secondary.usedPercent),
  };
  if (limit.spendControlReached || limit.rateLimitReachedType)
    result.hold = "Codex account limit reached";
  else if (
    limit.credits?.hasCredits !== false ||
    limit.credits?.unlimited !== false
  )
    result.hold = "Codex credit balance not confirmed empty";
  return attachResets(
    result,
    typeof limit.primary.resetsAt === "number"
      ? validReset(limit.primary.resetsAt * 1000, FIVE_HOUR_MS, now)
      : undefined,
    typeof limit.secondary.resetsAt === "number"
      ? validReset(limit.secondary.resetsAt * 1000, WEEKLY_MS, now)
      : undefined,
  );
}

/** Percentage points since this call began, including concurrent account use. */
export function spendHold(
  start: Balance,
  current: Balance | null,
): string | undefined {
  if (!current) return "Quota unavailable";
  if (start.weekly - current.weekly >= 5)
    return "Weekly balance fell by at least 5 points";
  if (
    start.fiveHour !== null &&
    current.fiveHour !== null &&
    start.fiveHour - current.fiveHour >= 15
  )
    return "Five-hour balance fell by at least 15 points";
  return reason(current);
}

export function reason(b: Balance | null): string | undefined {
  if (!b) return "Quota unavailable";
  if (b.weekly <= 30) return "Weekly reserve reached";
  if (b.fiveHour !== null && b.fiveHour < 20)
    return "Five-hour allowance below 20%";
  return b.hold;
}

export function unattendedHold(
  b: Balance | null,
  now = Date.now(),
): string | undefined {
  const base = reason(b);
  if (base) return base;
  const hour = new Date(now).getHours();
  if (b && b.fiveHour !== null && hour >= 8 && hour < 20 && b.fiveHour < 30)
    return "Five-hour allowance below 30% during interactive hours";
  return undefined;
}

function crossedReset(
  prev: number | undefined,
  next: number | undefined,
  end: number,
): boolean {
  return (
    (prev !== undefined && (!Number.isFinite(prev) || prev <= end)) ||
    (next !== undefined && (!Number.isFinite(next) || next <= end)) ||
    (prev !== undefined && next !== undefined && Math.abs(next - prev) > 60_000)
  );
}

/** Estimate percentage-point quota cost of one isolated call. Estimates only. */
export function quotaCost(
  before: Balance | null,
  after: Balance | null,
  start: number,
  end: number,
  overlap = false,
): QuotaCost {
  if (overlap) return { excluded: "Overlapping factory usage" };
  if (!before || !after) return { excluded: "Missing quota snapshot" };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
    return { excluded: "Invalid call window" };
  const reasons: string[] = [];
  const measure = (
    prev: number | null,
    next: number | null,
    prevReset: number | undefined,
    nextReset: number | undefined,
    spike: number,
    label: string,
  ): { value?: number; spike?: string } => {
    if (
      prev === null ||
      next === null ||
      !Number.isFinite(prev) ||
      !Number.isFinite(next)
    ) {
      reasons.push(`Missing ${label} balance`);
      return {};
    }
    if (crossedReset(prevReset, nextReset, end)) {
      reasons.push(`${label} reset window crossed or stale`);
      return {};
    }
    const delta = Number((prev - next).toFixed(4));
    if (delta < 0) {
      reasons.push(`Negative ${label} delta`);
      return {};
    }
    if (delta === 0) {
      reasons.push(`Zero ${label} delta (delayed)`);
      return {};
    }
    return delta >= spike
      ? { spike: `${label} spike (>=${spike} pp)` }
      : { value: delta };
  };
  const w = measure(
    before.weekly,
    after.weekly,
    before.weeklyResetAt,
    after.weeklyResetAt,
    5,
    "Weekly",
  );
  if (w.spike) return { excluded: w.spike };
  const f = measure(
    before.fiveHour,
    after.fiveHour,
    before.fiveHourResetAt,
    after.fiveHourResetAt,
    15,
    "Five-hour",
  );
  if (f.spike) return { excluded: f.spike };
  if (w.value === undefined && f.value === undefined)
    return { excluded: reasons[0] ?? "No usable quota delta" };
  return {
    ...(w.value !== undefined ? { weekly: w.value } : {}),
    ...(f.value !== undefined ? { fiveHour: f.value } : {}),
  };
}

async function codex(env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn("codex", ["app-server"], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 12000,
  });
  const lines = createInterface({ input: child.stdout });
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  const send = (message: object) =>
    child.stdin.write(JSON.stringify(message) + "\n");
  try {
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "dark-factory", version: "1" } },
    });
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id === 1 && response.result) {
        send({ method: "initialized", params: {} });
        send({ id: 2, method: "account/rateLimits/read", params: {} });
      }
      if (response.id === 2) return line;
    }
    throw Error("No limits");
  } finally {
    lines.close();
    child.kill();
  }
}

// Claude exposes /usage in its interactive UI. Never accept trust dialogs.
const usageScreen = String.raw`
set timeout 8
set stty_init "rows 60 columns 132"
log_user 0
spawn -noecho claude --strict-mcp-config --setting-sources ""
expect {
 "trust" {exit 1}
 "❯" {}
 timeout {exit 1}
 eof {exit 1}
}
after 400
send -- "/usage"
expect {
 "trust" {exit 1}
 "plan" {}
 timeout {exit 1}
 eof {exit 1}
}
send -- "\r"
# Consume incremental paints. A resize requests a complete, readable frame.
expect -timeout 4 {
 timeout {}
 eof {exit 1}
}
log_user 1
stty rows 62 columns 145 < $spawn_out(slave,name)
expect -timeout 2 {
 timeout {}
 eof {exit 1}
}
log_user 0
send -- "\033"
after 200
send -- "\003\003"
expect eof
`;

export async function balance(
  role: Provider,
  strictBilling = false,
): Promise<Balance | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: "xterm-256color" };
  for (const key of Object.keys(env))
    if (
      /^(XAI_|GROK_|CURSOR_|OPENAI_|ANTHROPIC_|CLAUDE_CODE_USE_|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_|GH_TOKEN|GITHUB_TOKEN)/.test(
        key,
      )
    )
      delete env[key];
  try {
    if (role === "codex") return parseBalance(role, await codex(env));
    const cli =
      role === "claude"
        ? spawnSync("/usr/bin/expect", ["-c", usageScreen], {
            cwd: join(import.meta.dirname, "../dark-war"),
            env,
            encoding: "utf8",
            timeout: 18000,
          })
        : spawnSync(role === "grok" ? "grok" : "agy", ["usage", "--json"], {
            env,
            encoding: "utf8",
            timeout: 15000,
          });
    if (cli.status !== 0) return null;
    let allowGrok = false;
    if (role === "grok") {
      try {
        allowGrok =
          readFileSync(
            join(import.meta.dirname, "runs", ".grok-included"),
            "utf8",
          ).trim() === "Premium";
      } catch {
        /* No local override. */
      }
    }
    return parseBalance(role, cli.stdout, allowGrok && !strictBilling);
  } catch {
    return null;
  }
}

export async function balances() {
  const codex = await balance("codex");
  const [claude, gemini, grok] = await Promise.all([
    balance("claude"),
    balance("gemini"),
    balance("grok"),
  ]);
  return { codex, claude, gemini, grok };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await balances());
