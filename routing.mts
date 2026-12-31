/** Local discovery and deterministic routing. No model requests, secrets or issue text. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDERS, preflight, cleanEnv, type Provider } from "./agents.mts";
import { balance, reason, type Balance } from "./quota.mts";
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
}
type Sample = Model & {
  task: string;
  ok: boolean;
  tokens?: number;
  ms: number;
  id: string;
  applied?: boolean;
  at?: number;
};
const names = ["low", "medium", "high"];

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
): Promise<Health[]> {
  const results: Health[] = [];
  for (const provider of roles) {
    const h: Health = { provider, models: [], remaining: null };
    try {
      h.models = catalog(provider);
      if (!h.models.length) throw Error("No supported models found");
      preflight(dir, provider, h.models[0].model);
      h.remaining = await balance(provider);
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
function recent(samples: Sample[]): Load {
  const load: Load = {};
  const since = Date.now() - 86400000;
  for (const s of samples)
    if (!s.applied && s.provider && (s.at ?? 0) >= since)
      load[s.provider] = (load[s.provider] ?? 0) + 1;
  return load;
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
  samples: Sample[] = [],
  load = recent(samples),
  restrictions?: RouteRestrictions,
) {
  const blocked = blockedProviders(a, restrictions);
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
      const hold = blocked[h.provider] ?? h.hold;
      if (
        !b ||
        hold ||
        reason(b) ||
        h.provider === a.reviewer ||
        (a.builder !== "auto" && a.builder !== h.provider)
      )
        return [];
      const capacity = Math.min(
        (b.weekly - 30) / 70,
        b.fiveHour === null ? 1 : (b.fiveHour - 20) / 80,
      );
      return h.models
        .filter((m) => (a.model ? m.model === a.model : m.tier >= floor))
        .map((m) => {
          const past = samples
            .filter(
              (s) =>
                s.provider === m.provider &&
                s.model === m.model &&
                s.task === task &&
                !s.applied,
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
          const accepted = past.filter((s) =>
            samples.some((r) => r.applied && r.id === s.id),
          ).length;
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
            5 * speed;
          return {
            ...m,
            task,
            strategy,
            effort: names[m.tier],
            score: +score.toFixed(2),
            samples: n,
            accepted,
            averageTokens: cost,
            capacity: +capacity.toFixed(2),
            recentJobs: load[m.provider] ?? 0,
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
    const hold = blocked[h.provider] ?? h.hold;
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

function historyFor(root: string): Sample[] {
  const file = join(root, "history.jsonl");
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

export function project(
  approvals: Approval[],
  health: Health[],
  history: Sample[] = [],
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
  return rank(a, await discover(dir, roles), history, undefined, restrictions);
}

export function record(dir: string, event: object) {
  appendFileSync(
    join(dir, "../history.jsonl"),
    JSON.stringify({ ...event, id: dir.split("/").at(-1), at: Date.now() }) +
      "\n",
  );
}
