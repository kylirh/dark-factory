/** Offline tests for Phase 10 quota resets, cost estimates, and resource routing. */
import {
  parseBalance,
  quotaCost,
  reason,
  unattendedHold,
  type Balance,
} from "./quota.mts";
import {
  rank,
  type Health,
  type HistorySample,
  type Sample,
} from "./routing.mts";
import { approve } from "./queue.mts";
import { test } from "node:test";
import { strict as assert } from "node:assert";

const COMMIT = "a".repeat(40);
const localTime = (hour: number, minute = 0) =>
  new Date(2026, 3, 15, hour, minute, 0, 0).getTime();

function sample(
  over: Partial<Sample> & Pick<Sample, "provider" | "model" | "id">,
): Sample {
  return {
    tier: 1,
    task: "standard",
    ok: true,
    ms: 30_000,
    ...over,
  };
}

test("parseBalance extracts valid reset timestamps and ignores stale or implausible ones", () => {
  const now = localTime(12, 0);
  const codex = (pReset?: unknown, sReset?: unknown) =>
    parseBalance(
      "codex",
      JSON.stringify({
        result: {
          rateLimits: {
            limitId: "codex",
            credits: { hasCredits: false, unlimited: false },
            primary: {
              windowDurationMins: 300,
              usedPercent: 20,
              ...(pReset !== undefined ? { resetsAt: pReset } : {}),
            },
            secondary: {
              windowDurationMins: 10080,
              usedPercent: 35,
              ...(sReset !== undefined ? { resetsAt: sReset } : {}),
            },
          },
        },
      }),
      false,
      now,
    );
  const pSec = Math.floor((now + 2 * 3_600_000) / 1000);
  const sSec = Math.floor((now + 3 * 86_400_000) / 1000);
  const cOk = codex(pSec, sSec);
  assert.equal(cOk.fiveHourResetAt, pSec * 1000);
  assert.equal(cOk.weeklyResetAt, sSec * 1000);
  assert.equal(JSON.parse(JSON.stringify(cOk)).fiveHourResetAt, pSec * 1000);
  // Stale and implausible beyond window are ignored without throwing.
  const cBad = codex(
    Math.floor((now - 60_000) / 1000),
    Math.floor((now + 14 * 86_400_000) / 1000),
  );
  assert.equal(cBad.fiveHourResetAt, undefined);
  assert.equal(cBad.weeklyResetAt, undefined);
  assert.equal(
    codex(Math.floor((now + 6 * 3_600_000) / 1000)).fiveHourResetAt,
    undefined,
  );

  const grokAt = now + 2 * 86_400_000;
  const gOk = parseBalance(
    "grok",
    JSON.stringify({
      status: "ok",
      period: "weekly",
      plan: "Pro",
      usedPercent: 25,
      resetsAt: new Date(grokAt).toISOString(),
      partialFailure: null,
      payAsYouGo: { mode: "disabled" },
    }),
    false,
    now,
  );
  assert.equal(gOk.weeklyResetAt, grokAt);
  assert.equal(JSON.parse(JSON.stringify(gOk)).weeklyResetAt, grokAt);
  assert.deepEqual(gOk, { fiveHour: null, weekly: 75, weeklyResetAt: grokAt });
  const gFar = parseBalance(
    "grok",
    JSON.stringify({
      status: "ok",
      period: "weekly",
      plan: "Pro",
      usedPercent: 25,
      resetsAt: new Date(now + 15 * 86_400_000).toISOString(),
      partialFailure: null,
      payAsYouGo: { mode: "disabled" },
    }),
    false,
    now,
  );
  assert.equal(gFar.weeklyResetAt, undefined);

  const gem5h = now + 3_600_000;
  const gemW = now + 5 * 86_400_000;
  const gemOk = parseBalance(
    "gemini",
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  remaining_fraction: 0.6,
                  reset_time: new Date(gem5h).toISOString(),
                },
                {
                  id: "gemini-weekly",
                  remaining_fraction: 0.8,
                  reset_time: new Date(gemW).toISOString(),
                },
              ],
            },
          ],
        },
      },
    }),
    false,
    now,
  );
  assert.equal(gemOk.fiveHourResetAt, gem5h);
  assert.equal(gemOk.weeklyResetAt, gemW);
  const gemBad = parseBalance(
    "gemini",
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  remaining_fraction: 0.6,
                  reset_time: "not-a-date",
                },
                {
                  id: "gemini-weekly",
                  remaining_fraction: 0.8,
                  reset_time: new Date(now - 1000).toISOString(),
                },
              ],
            },
          ],
        },
      },
    }),
    false,
    now,
  );
  assert.equal(gemBad.fiveHourResetAt, undefined);
  assert.equal(gemBad.weeklyResetAt, undefined);
});

test("unattendedHold enforces 30% five-hour floor during 08-20 local wall clock", () => {
  const tight: Balance = { weekly: 80, fiveHour: 29 };
  assert.equal(reason(tight), undefined);
  assert.match(unattendedHold(tight, localTime(8, 0))!, /30%/);
  assert.match(unattendedHold(tight, localTime(19, 59))!, /30%/);
  assert.equal(unattendedHold(tight, localTime(7, 59)), undefined);
  assert.equal(unattendedHold(tight, localTime(20, 0)), undefined);
  assert.equal(
    unattendedHold({ weekly: 80, fiveHour: 30 }, localTime(12, 0)),
    undefined,
  );
  assert.equal(
    unattendedHold({ weekly: 80, fiveHour: null }, localTime(12, 0)),
    undefined,
  );
  assert.match(
    unattendedHold({ weekly: 30, fiveHour: 90 }, localTime(23, 0))!,
    /reserve/,
  );
  assert.match(
    unattendedHold({ weekly: 80, fiveHour: 19 }, localTime(2, 0))!,
    /20%/,
  );
  assert.match(unattendedHold(null, localTime(2, 0))!, /unavailable/);
});

test("quotaCost computes clean deltas and excludes delayed, negative, reset, overlap, and spikes", () => {
  const t0 = 1_000_000;
  const t1 = 1_060_000;
  const reset = t1 + 3_600_000;
  assert.deepEqual(
    quotaCost(
      {
        weekly: 80,
        fiveHour: 90,
        weeklyResetAt: reset,
        fiveHourResetAt: reset,
      },
      {
        weekly: 78.5,
        fiveHour: 86,
        weeklyResetAt: reset,
        fiveHourResetAt: reset,
      },
      t0,
      t1,
    ),
    { weekly: 1.5, fiveHour: 4 },
  );
  assert.deepEqual(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 80, fiveHour: 87 },
      t0,
      t1,
    ),
    { fiveHour: 3 },
  );
  assert.deepEqual(
    quotaCost(
      { weekly: 80, fiveHour: null },
      { weekly: 79, fiveHour: null },
      t0,
      t1,
    ),
    { weekly: 1 },
  );
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 79, fiveHour: 88 },
      t0,
      t1,
      true,
    ).excluded!,
    /Overlapping/,
  );
  assert.match(
    quotaCost(null, { weekly: 79, fiveHour: 88 }, t0, t1).excluded!,
    /Missing/,
  );
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 80, fiveHour: 90 },
      t0,
      t1,
    ).excluded!,
    /Zero/,
  );
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 82, fiveHour: 95 },
      t0,
      t1,
    ).excluded!,
    /Negative/,
  );
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 75, fiveHour: 88 },
      t0,
      t1,
    ).excluded!,
    /Weekly spike/,
  );
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: 90 },
      { weekly: 79, fiveHour: 75 },
      t0,
      t1,
    ).excluded!,
    /Five-hour spike/,
  );
  // Session reset crossed while weekly stays valid -> keeps weekly only.
  assert.deepEqual(
    quotaCost(
      {
        weekly: 80,
        fiveHour: 90,
        fiveHourResetAt: t0 + 30_000,
        weeklyResetAt: reset,
      },
      {
        weekly: 79,
        fiveHour: 88,
        fiveHourResetAt: t1 + 18_000_000,
        weeklyResetAt: reset,
      },
      t0,
      t1,
    ),
    { weekly: 1 },
  );
  // Both reset windows crossed -> excluded.
  assert.match(
    quotaCost(
      { weekly: 80, fiveHour: null, weeklyResetAt: t0 + 10_000 },
      { weekly: 79, fiveHour: null, weeklyResetAt: t1 + 600_000_000 },
      t0,
      t1,
    ).excluded!,
    /reset window/,
  );
});

test("rank attributes verified delivery to latest attempt only and ignores contaminated costs", () => {
  const now = localTime(22, 0);
  const a = approve("Add helper", ["src/a.ts"]);
  const health: Health[] = [
    {
      provider: "claude",
      remaining: { weekly: 85, fiveHour: 85 },
      models: [{ provider: "claude", model: "sonnet", tier: 1 }],
    },
    {
      provider: "gemini",
      remaining: { weekly: 85, fiveHour: 85 },
      models: [{ provider: "gemini", model: "gemini-test-medium", tier: 1 }],
    },
  ];
  const history: HistorySample[] = [
    // Job j1 attempted on gemini first, then retried on claude; only claude gets verified delivery.
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j1",
      ok: false,
      at: now - 10_000,
      quotaCost: { weekly: 2 },
    }),
    sample({
      provider: "claude",
      model: "sonnet",
      id: "j1",
      ok: true,
      at: now - 9_000,
      quotaCost: { weekly: 0.5 },
    }),
    { id: "j1", applied: true, commit: COMMIT },
    { id: "j1", applied: true, commit: COMMIT }, // Duplicate delivery does not double count.
    // Unverified manual apply and malformed commit do not count.
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j2",
      ok: true,
      at: now - 8_000,
      quotaCost: { weekly: 0.2 },
    }),
    { id: "j2", applied: true },
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j3",
      ok: true,
      at: now - 7_000,
      quotaCost: { weekly: -1 },
    }),
    { id: "j3", applied: true, commit: "short" },
    // Contaminated quota costs on gemini must be ignored (<3 trustworthy total -> unknown neutral).
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j4",
      ok: true,
      at: now - 6_000,
      quotaCost: { excluded: "Overlapping factory usage", weekly: 0.1 },
    }),
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j5",
      ok: true,
      at: now - 5_000,
      quotaCost: { weekly: 6 },
    }),
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j6",
      ok: true,
      at: now - 4_000,
      quotaCost: { fiveHour: 15 },
    }),
    sample({
      provider: "gemini",
      model: "gemini-test-medium",
      id: "j6b",
      ok: true,
      at: now - 3_500,
      quotaCost: { weekly: 0 },
    }),
    // Two more clean claude deliveries so claude reaches >=3 trustworthy costs.
    sample({
      provider: "claude",
      model: "sonnet",
      id: "j7",
      ok: true,
      at: now - 3_000,
      quotaCost: { weekly: 0.5 },
    }),
    { id: "j7", applied: true, commit: COMMIT },
    sample({
      provider: "claude",
      model: "sonnet",
      id: "j8",
      ok: true,
      at: now - 2_000,
      quotaCost: { fiveHour: 1.5 },
    }),
    { id: "j8", applied: true, commit: COMMIT },
  ];
  const decision = rank(a, health, history, {}, undefined, now);
  const claude = decision.choices.find((c) => c.provider === "claude")!;
  const gemini = decision.choices.find((c) => c.provider === "gemini")!;
  assert.equal(claude.accepted, 3);
  assert.equal(gemini.accepted, 0);
  assert.equal(claude.quotaSamples, 3);
  assert.equal(claude.medianQuotaCost, 0.5);
  assert.ok(claude.valueBonus > 0);
  assert.equal(gemini.quotaSamples, 2);
  assert.equal(gemini.medianQuotaCost, undefined);
  assert.equal(gemini.valueBonus, 0);
  assert.equal(decision.selected?.provider, "claude");
  assert.match(claude.explanation, /cost 0\.5pp/);
});

test("rank prefers higher delivery per percent and treats unknown cost as neutral", () => {
  const now = localTime(22, 0);
  const a = approve("Add helper", ["src/a.ts"]);
  const health: Health[] = [
    {
      provider: "claude",
      remaining: { weekly: 85, fiveHour: 85 },
      models: [{ provider: "claude", model: "sonnet", tier: 1 }],
    },
    {
      provider: "gemini",
      remaining: { weekly: 85, fiveHour: 85 },
      models: [{ provider: "gemini", model: "gemini-test-medium", tier: 1 }],
    },
    {
      provider: "grok",
      remaining: { weekly: 85, fiveHour: null },
      models: [{ provider: "grok", model: "grok-4.7", tier: 1 }],
    },
  ];
  const history: HistorySample[] = [];
  for (let i = 0; i < 4; i++) {
    history.push(
      sample({
        provider: "claude",
        model: "sonnet",
        id: `c-${i}`,
        quotaCost: { weekly: 0.4 },
      }),
      { id: `c-${i}`, applied: true, commit: COMMIT },
      sample({
        provider: "gemini",
        model: "gemini-test-medium",
        id: `g-${i}`,
        quotaCost: { weekly: 3.5 },
      }),
      { id: `g-${i}`, applied: true, commit: COMMIT },
    );
  }
  // Only 2 trustworthy samples for grok -> stays unknown neutral.
  history.push(
    sample({
      provider: "grok",
      model: "grok-4.7",
      id: "k-0",
      quotaCost: { weekly: 4 },
    }),
    sample({
      provider: "grok",
      model: "grok-4.7",
      id: "k-1",
      quotaCost: { weekly: 4 },
    }),
  );
  const decision = rank(a, health, history, {}, undefined, now);
  const claude = decision.choices.find((c) => c.provider === "claude")!;
  const gemini = decision.choices.find((c) => c.provider === "gemini")!;
  const grok = decision.choices.find((c) => c.provider === "grok")!;
  assert.ok(claude.deliveryPerPercent! > gemini.deliveryPerPercent!);
  assert.ok(claude.score > gemini.score);
  assert.equal(grok.medianQuotaCost, undefined);
  assert.equal(grok.valueBonus, 0);
  assert.match(grok.explanation, /unknown \(neutral\)/);
  assert.equal(decision.selected?.provider, "claude");
});

test("rank applies bounded reset bonus, interactive hours penalty, unattended hold, and preserves pins", () => {
  const day = localTime(13, 0);
  const night = localTime(23, 0);
  const a = approve("Add helper", ["src/a.ts"]);

  // Reset bonus bounded <=4 only within 1h session / 12h weekly.
  const resetHealth: Health[] = [
    {
      provider: "claude",
      remaining: {
        weekly: 90,
        fiveHour: 90,
        fiveHourResetAt: night + 10 * 60_000,
        weeklyResetAt: night + 60 * 60_000,
      },
      models: [{ provider: "claude", model: "sonnet", tier: 1 }],
    },
    {
      provider: "gemini",
      remaining: {
        weekly: 90,
        fiveHour: 90,
        fiveHourResetAt: night + 2 * 3_600_000,
        weeklyResetAt: night + 24 * 3_600_000,
      },
      models: [{ provider: "gemini", model: "gemini-test-medium", tier: 1 }],
    },
  ];
  const resetDecision = rank(a, resetHealth, [], {}, undefined, night);
  const claudeR = resetDecision.choices.find((c) => c.provider === "claude")!;
  const geminiR = resetDecision.choices.find((c) => c.provider === "gemini")!;
  assert.ok(claudeR.resetBonus > 0 && claudeR.resetBonus <= 4);
  assert.equal(geminiR.resetBonus, 0);
  assert.equal(resetDecision.selected?.provider, "claude");

  // Scarce capacity: interactive hours penalty and unattended 30% floor.
  const scarceHealth: Health[] = [
    {
      provider: "claude",
      remaining: { weekly: 80, fiveHour: 25 },
      models: [{ provider: "claude", model: "sonnet", tier: 1 }],
    },
    {
      provider: "gemini",
      remaining: { weekly: 80, fiveHour: 80 },
      models: [{ provider: "gemini", model: "gemini-test-medium", tier: 1 }],
    },
  ];
  const interactive = rank(a, scarceHealth, [], {}, undefined, day);
  assert.ok(
    interactive.choices.find((c) => c.provider === "claude")!
      .interactivePenalty > 0,
  );
  assert.equal(
    interactive.choices.find((c) => c.provider === "gemini")!
      .interactivePenalty,
    0,
  );
  assert.equal(
    rank(a, scarceHealth, [], {}, undefined, night).choices.find(
      (c) => c.provider === "claude",
    )!.interactivePenalty,
    0,
  );

  // Unattended excludes claude (<30% 5h) during day, allows at night, and never falls back on pins.
  const unattendedDay = rank(
    a,
    scarceHealth,
    [],
    {},
    { unattended: true },
    day,
  );
  assert.equal(unattendedDay.selected?.provider, "gemini");
  assert.ok(unattendedDay.choices.every((c) => c.provider !== "claude"));
  assert.match(unattendedDay.excluded.join(" "), /claude:.*30%/);

  const pinnedHeld = rank(
    approve("Add helper", ["src/a.ts", "--builder", "claude"]),
    scarceHealth,
    [],
    {},
    { unattended: true },
    day,
  );
  assert.equal(pinnedHeld.selected, undefined);

  const pinnedNight = rank(
    approve("Add helper", ["src/a.ts", "--builder", "claude"]),
    scarceHealth,
    [],
    {},
    { unattended: true },
    night,
  );
  assert.equal(pinnedNight.selected?.provider, "claude");

  // Comparable history is capped to the last 20 attempts per model/task.
  const many: HistorySample[] = [
    ...Array.from({ length: 5 }, (_, i) =>
      sample({
        provider: "claude",
        model: "sonnet",
        id: `old-${i}`,
        ok: false,
        quotaCost: { weekly: 4 },
      }),
    ),
    ...Array.from({ length: 20 }, (_, i) =>
      sample({
        provider: "claude",
        model: "sonnet",
        id: `new-${i}`,
        ok: true,
        quotaCost: { weekly: 0.5 },
      }),
    ),
  ];
  const capped = rank(a, [resetHealth[0]], many, {}, undefined, night);
  assert.equal(capped.choices[0].samples, 20);
  assert.equal(capped.choices[0].medianQuotaCost, 0.5);
});
