/** Local discovery and deterministic routing. No model requests, secrets or issue text. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDERS, preflight, cleanEnv, type Provider } from "./agents.mts";
import {
  balance,
  reason,
  unattendedHold,
  type Balance,
  type QuotaCost,
} from "./quota.mts";
import type { Approval } from "./queue.mts";

export type Strategy = "balanced" | "quality" | "economy";
export type Model = { provider: Provider; model: string; tier: number };
export type Health = {
  provider: Provider;
  models: Model[];
  remaining: Balance | null;
  hold?: string;
};
export interface RouteRestrictions {
  exclude?: Partial<Record<Provider, string>>;
  unattended?: boolean;
}
export type Sample = Model & {
  task: string;
  ok: boolean;
  tokens?: number;
  ms: number;
  id: string;
  applied?: false;
  commit?: string;
  at?: number;
  quotaCost?: QuotaCost;
};
export type HistorySample =
  | Sample
  | { id: string; applied: true; commit?: string; at?: number };
const names = ["low", "medium", "high"];
const HEX40 = /^[0-9a-f]{40}$/;

function catalog(role: Provider): Model[] {
  const models: Model[] = [];
  function add(model: string, tier: number) {
    if (/^[a-z0-9][a-z0-9.-]*$/i.test(model))
      models.push({ provider: role, model, tier });
  }
  if (role === "claude") {
    // Claude Code offers aliases rather than an account model listing.
    ["haiku", "sonnet", "opus"].forEach(add);
  } else if (role === "codex") {
    const data = JSON.parse(
      readFileSync(join(homedir(), ".codex", "models_cache.json"), "utf8"),
    );
    for (const item of data.models) {
      if (item.visibility !== "list" || !/^gpt-[\w.-]+$/.test(item.slug))
        continue;
      add(
        item.slug,
        /luna|mini/.test(item.slug) ? 0 : /astra/.test(item.slug) ? 2 : 1,
      );
    }
  } else {
    const list = spawnSync(role === "gemini" ? "agy" : "grok", ["models"], {
      encoding: "utf8",
      env: cleanEnv(),
      timeout: 15000,
    });
    if (list.status !== 0) throw Error("Model list unavailable");
    for (const line of list.stdout.split("\n")) {
      const id = line
        .trim()
        .replace(/^[-*]\s+/, "")
        .split(/\s/)[0];
      if (
        role === "gemini" &&
        /^gemini-[\w.-]+-(low|medium|high|xhigh)$/.test(id)
      )
        add(id, id.endsWith("-low") ? 0 : id.endsWith("-medium") ? 1 : 2);
      if (role === "grok" && /^grok-\d+(\.\d+)*$/.test(id)) add(id, 1);
    }
  }
  return models;
}

export async function discover(
  dir: string,
  roles: readonly Provider[] = PROVIDERS,
  strictBilling = false,
): Promise<Health[]> {
  const results: Health[] = [];
  for (const provider of roles) {
    const h: Health = { provider, models: [], remaining: null };
    try {
      h.models = catalog(provider);
      if (!h.models.length) throw Error("No supported models found");
      preflight(dir, provider, h.models[0].model);
      h.remaining = await balance(provider, strictBilling);
      h.hold = reason(h.remaining);
    } catch (e) {
      h.hold = e instanceof SyntaxError ? "Model list unavailable" : String(e);
    }
    results.push(h);
  }
  return results;
}

export function classify(a: Approval) {
  const paths = a.paths.join(" ");
  if (
    /server\/|src\/net\/|save|serializ|protocol|checkpoint|multiplayer|physics|migration/i.test(
      paths + " " + a.brief.split("\n")[0],
    )
  )
    return "complex";
  if (a.paths.every((p) => /\.md$/.test(p))) return "docs";
  if (a.paths.every((p) => /\.test\.[cm]?[tj]s$/.test(p))) return "tests";
  return a.paths.length > 4 || paths.includes("*") ? "complex" : "standard";
}

type Load = Partial<Record<Provider, number>>;
function recent(samples: HistorySample[], now = Date.now()): Load {
  const load: Load = {};
  const since = now - 86400000;
  for (const s of samples)
    if (!s.applied && s.provider && (s.at ?? 0) >= since)
      load[s.provider] = (load[s.provider] ?? 0) + 1;
  return load;
}

function trustworthyCost(q?: QuotaCost): number | undefined {
  if (!q || q.excluded) return undefined;
  if (
    q.weekly !== undefined &&
    (!Number.isFinite(q.weekly) || q.weekly < 0 || q.weekly >= 5)
  )
    return undefined;
  if (
    q.fiveHour !== undefined &&
    (!Number.isFinite(q.fiveHour) || q.fiveHour < 0 || q.fiveHour >= 15)
  )
    return undefined;
  const w = typeof q.weekly === "number" && q.weekly > 0 ? q.weekly : 0;
  const f = typeof q.fiveHour === "number" && q.fiveHour > 0 ? q.fiveHour : 0;
  return w > 0 || f > 0 ? Math.max(w, f / 3) : undefined;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function deliveredAttempts(samples: HistorySample[]): Set<Sample> {
  const verifiedIds = new Set<string>();
  const latest = new Map<string, Sample>();
  for (const s of samples) {
    if (typeof s.id !== "string" || !s.id) continue;
    if (s.applied === true) {
      if (typeof s.commit === "string" && HEX40.test(s.commit))
        verifiedIds.add(s.id);
      continue;
    }
    const prev = latest.get(s.id);
    if (
      !prev ||
      (s.at !== undefined && prev.at !== undefined ? s.at >= prev.at : true)
    )
      latest.set(s.id, s);
  }
  const delivered = new Set<Sample>();
  for (const id of verifiedIds) {
    const hit = latest.get(id);
    if (hit) delivered.add(hit);
  }
  return delivered;
}

function resetBonusFor(b: Balance, now: number): number {
  let bonus = 0;
  const add = (
    resetAt: number | undefined,
    winMs: number,
    headroom: number,
  ) => {
    if (resetAt === undefined) return;
    const rem = resetAt - now;
    if (rem > 0 && rem <= winMs)
      bonus = Math.max(
        bonus,
        4 * Math.max(0, headroom) * (0.5 + 0.5 * (1 - rem / winMs)),
      );
  };
  if (b.fiveHour !== null)
    add(b.fiveHourResetAt, 3_600_000, (b.fiveHour - 20) / 80);
  add(b.weeklyResetAt, 43_200_000, (b.weekly - 30) / 70);
  return +Math.min(4, bonus).toFixed(2);
}

function interactivePenaltyFor(b: Balance, now: number): number {
  const hour = new Date(now).getHours();
  if (hour < 8 || hour >= 20) return 0;
  const fiveHourPen =
    b.fiveHour !== null && b.fiveHour < 45 ? ((45 - b.fiveHour) / 25) * 6 : 0;
  const weeklyPen = b.weekly < 45 ? ((45 - b.weekly) / 15) * 4 : 0;
  return +Math.min(8, fiveHourPen + weeklyPen).toFixed(2);
}

function blockedProviders(a: Approval, restrictions?: RouteRestrictions) {
  const blocked = { ...restrictions?.exclude };
  if (a.designReviewer) blocked[a.designReviewer] = "Reviewed the design";
  // Codex reads this checkout with shell commands.
  if (/\bdo not run (?:any |shell )?commands\b/i.test(a.brief))
    blocked.codex ??= "Brief prohibits commands needed for local file access";
  return blocked;
}

export function rank(
  a: Approval,
  health: Health[],
  samples: HistorySample[] = [],
  load?: Load,
  restrictions?: RouteRestrictions,
  now = Date.now(),
) {
  const recentLoad = load ?? recent(samples, now);
  const blocked = blockedProviders(a, restrictions);
  const checkHold = (b: Balance | null) =>
    restrictions?.unattended ? unattendedHold(b, now) : reason(b);
  const delivered = deliveredAttempts(samples);
  const task = classify(a),
    strategy = a.strategy ?? "balanced";
  const floor = task === "complex" ? 2 : task === "standard" ? 1 : 0;
  const target =
    strategy === "quality"
      ? 2
      : strategy === "balanced" && task === "tests"
        ? 1
        : floor;
  const choices = health
    .flatMap((h) => {
      const b = h.remaining;
      const hold = blocked[h.provider] ?? h.hold ?? checkHold(b);
      if (
        !b ||
        hold ||
        h.provider === a.reviewer ||
        (a.builder !== "auto" && a.builder !== h.provider)
      )
        return [];
      const capacity = Math.min(
        (b.weekly - 30) / 70,
        b.fiveHour === null ? 1 : (b.fiveHour - 20) / 80,
      );
      const resetBonus = resetBonusFor(b, now);
      const interactivePenalty = interactivePenaltyFor(b, now);
      return h.models
        .filter((m) => (a.model ? m.model === a.model : m.tier >= floor))
        .map((m) => {
          const past = samples
            .filter(
              (s): s is Sample =>
                !s.applied &&
                s.provider === m.provider &&
                s.model === m.model &&
                s.task === task,
            )
            .slice(-20);
          const n = past.length;
          const known = past.filter((s) => s.tokens !== undefined);
          const cost =
            known.length >= 3
              ? known.reduce((t, s) => t + s.tokens!, 0) / known.length
              : undefined;
          const fit = 1 - Math.abs(m.tier - target) * 0.45;
          const success = (past.filter((s) => s.ok).length + 3) / (n + 4);
          const accepted = past.filter((s) => delivered.has(s)).length;
          const deliveryRate = (accepted + 1) / (n + 4);
          const quotaCosts = past
            .map((s) => trustworthyCost(s.quotaCost))
            .filter((c): c is number => c !== undefined);
          const medianQuotaCost =
            quotaCosts.length >= 3 ? median(quotaCosts) : undefined;
          const deliveryPerPercent =
            medianQuotaCost !== undefined
              ? deliveryRate / medianQuotaCost
              : undefined;
          const valueWeight =
            strategy === "economy" ? 20 : strategy === "quality" ? 8 : 16;
          const valueBonus =
            deliveryPerPercent !== undefined
              ? (deliveryPerPercent / (deliveryPerPercent + 0.5) - 0.5) *
                valueWeight
              : 0;
          const efficiency =
            cost === undefined ? 1 - m.tier * 0.32 : 1 / (1 + cost / 40000);
          const speed =
            n >= 3
              ? 1 / (1 + past.reduce((t, s) => t + s.ms, 0) / n / 120000)
              : 0.5;
          const score =
            35 * fit +
            25 * success +
            (3 * accepted) / (n + 4) +
            20 * capacity +
            (strategy === "economy" ? 30 : strategy === "quality" ? 3 : 15) *
              efficiency +
            5 * speed +
            valueBonus +
            resetBonus -
            interactivePenalty;
          const notes = [
            `fit ${fit.toFixed(2)}`,
            `ok ${(success * 100).toFixed(0)}%`,
            `cap ${(capacity * 100).toFixed(0)}%`,
            medianQuotaCost !== undefined
              ? `cost ${medianQuotaCost}pp (${deliveryPerPercent!.toFixed(2)} del/pp, ${valueBonus >= 0 ? "+" : ""}${valueBonus.toFixed(1)})`
              : "cost unknown (neutral)",
            ...(resetBonus > 0 ? [`reset +${resetBonus}`] : []),
            ...(interactivePenalty > 0 ? [`hours -${interactivePenalty}`] : []),
          ];
          return {
            ...m,
            task,
            strategy,
            effort: names[m.tier],
            score: +score.toFixed(2),
            samples: n,
            accepted,
            deliveryRate: +deliveryRate.toFixed(3),
            averageTokens: cost,
            quotaSamples: quotaCosts.length,
            medianQuotaCost,
            deliveryPerPercent:
              deliveryPerPercent !== undefined
                ? +deliveryPerPercent.toFixed(3)
                : undefined,
            valueBonus: +valueBonus.toFixed(2),
            resetBonus,
            interactivePenalty,
            capacity: +capacity.toFixed(2),
            recentJobs: recentLoad[m.provider] ?? 0,
            explanation: notes.join(", "),
          };
        });
    })
    .sort((x, y) => y.score - x.score);
  // Compare providers only within the winning capability tier and score band.
  const best = choices[0];
  const spread = a.builder === "auto" && !a.model && strategy === "balanced";
  const selected = spread
    ? choices
        .filter((c) => c.tier === best.tier && best.score - c.score <= 12.5)
        .sort((x, y) => x.recentJobs - y.recentJobs || y.score - x.score)[0]
    : best;
  const excluded: string[] = [];
  const seen = new Set<Provider>();
  for (const h of health) {
    const hold = blocked[h.provider] ?? h.hold ?? checkHold(h.remaining);
    if (hold) {
      excluded.push(h.provider + ": " + hold);
      seen.add(h.provider);
    }
  }
  for (const provider of PROVIDERS) {
    if (blocked[provider] && !seen.has(provider))
      excluded.push(provider + ": " + blocked[provider]);
  }
  return {
    task,
    strategy,
    selected,
    rationale: !selected
      ? "No eligible model"
      : selected !== best
        ? "Lower recent workload among comparable models"
        : "Highest eligible score",
    choices,
    excluded,
  };
}

function historyFor(root: string): HistorySample[] {
  const file = join(root, "history.jsonl");
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            const entry = JSON.parse(line);
            return typeof entry?.id === "string" ? [entry] : [];
          } catch {
            return [];
          }
        })
    : [];
}

export function project(
  approvals: Approval[],
  health: Health[],
  history: HistorySample[] = [],
) {
  const load = recent(history);
  return approvals.map((a) => {
    const result = rank(a, health, history, load);
    const picked = result.selected;
    if (picked) load[picked.provider] = (load[picked.provider] ?? 0) + 1;
    return result;
  });
}

export async function preview(root: string, approvals: Approval[]) {
  return project(
    approvals,
    await discover(import.meta.dirname),
    historyFor(root),
  );
}

export async function route(
  dir: string,
  a: Approval,
  restrictions?: RouteRestrictions,
) {
  const history = historyFor(join(dir, ".."));
  const blocked = blockedProviders(a, restrictions);
  const roles = PROVIDERS.filter(
    (p) =>
      !blocked[p] &&
      (a.builder === "auto" || a.builder === p) &&
      p !== a.reviewer,
  );
  return rank(
    a,
    await discover(dir, roles, restrictions?.unattended),
    history,
    undefined,
    restrictions,
  );
}

export function record(dir: string, event: object) {
  appendFileSync(
    join(dir, "../history.jsonl"),
    JSON.stringify({ ...event, id: dir.split("/").at(-1), at: Date.now() }) +
      "\n",
  );
}
