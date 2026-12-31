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
};
export class QuotaSkip extends Error {}

function percent(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 100)
    throw Error("Invalid quota");
  return n;
}

export function parseBalance(
  role: Provider,
  raw: string,
  allowGrokPremium = false,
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
    if (
      data.status !== "ok" ||
      data.period !== "weekly" ||
      !data.plan ||
      data.partialFailure != null ||
      !(Date.parse(data.resetsAt) > Date.now())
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
    return result;
  }
  if (role === "gemini") {
    const buckets = data.command.data.groups.find(
      (g: { name: string }) => g.name === "Gemini Models",
    ).buckets;
    const remaining = (id: string) => {
      const n = buckets.find(
        (b: { id: string }) => b.id === id,
      )?.remaining_fraction;
      if (typeof n !== "number") throw Error("Missing Gemini limit");
      return percent(n * 100);
    };
    return {
      fiveHour: remaining("gemini-5h"),
      weekly: remaining("gemini-weekly"),
    };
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
  return result;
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

export async function balance(role: Provider): Promise<Balance | null> {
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
    return parseBalance(role, cli.stdout, allowGrok);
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
