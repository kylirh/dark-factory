/** Fake clocks and local files only. */
import {
  finishProgress,
  IDLE_STOP_MS,
  IDLE_WARN_MS,
  readApprovedFile,
  sampleProgress,
  startProgress,
} from "./progress.mts";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function job(): { dir: string; work: string } {
  const dir = mkdtempSync(join(tmpdir(), "progress-"));
  const work = join(dir, "work");
  mkdirSync(work);
  return { dir, work };
}

const quota = { weekly: 80, fiveHour: 50 };

test("fake time warns at five idle minutes and stops at ten", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(work, "note"), "base\n");
  const start = 1_000_000;
  const tracker = startProgress(dir, work, ["note"], start, quota);
  const warn = sampleProgress(tracker, start + IDLE_WARN_MS, {
    weekly: 78.5,
    fiveHour: 50,
  });
  assert.equal(warn.warn, true);
  assert.equal(warn.stop, false);
  const before = sampleProgress(tracker, start + IDLE_STOP_MS - 1, quota);
  assert.equal(before.stop, false);
  const stop = sampleProgress(tracker, start + IDLE_STOP_MS, quota);
  assert.equal(stop.stop, true);
  const saved = JSON.parse(readFileSync(join(dir, "progress.json"), "utf8"));
  assert.equal(saved.state, "stop");
  assert.equal(saved.idle, IDLE_STOP_MS);
  assert.equal("note" in saved, false);
  assert.equal(JSON.stringify(saved).includes("base"), false);
});

test("progress resets idle time and atomic rename counts as a change", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(work, "note"), "base\n");
  const start = 2_000_000;
  const tracker = startProgress(dir, work, ["note"], start, quota);
  writeFileSync(join(work, "note.tmp"), "next\n");
  renameSync(join(work, "note.tmp"), join(work, "note"));
  const progressed = sampleProgress(tracker, start + 60_000, quota);
  assert.equal(progressed.record.state, "progress");
  assert.equal(progressed.record.changed, 1);
  const later = sampleProgress(
    tracker,
    start + 60_000 + IDLE_STOP_MS - 1,
    quota,
  );
  assert.equal(later.stop, false);
  const stop = sampleProgress(tracker, start + 60_000 + IDLE_STOP_MS, quota);
  assert.equal(stop.stop, true);
});

test("absent new files are observable and appearing is progress", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = 3_000_000;
  const tracker = startProgress(dir, work, ["fresh.ts"], start, quota);
  assert.equal(readApprovedFile(work, "fresh.ts").observable, true);
  assert.equal(readApprovedFile(work, "fresh.ts").hash, null);
  writeFileSync(join(work, "fresh.ts"), "created\n");
  const sample = sampleProgress(tracker, start + 1_000, quota);
  assert.equal(sample.record.state, "progress");
  assert.equal(sample.stop, false);
});

test("unobservable files, globs and review-style empty paths never stop", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(work, "big"), "x".repeat(1_048_577));
  writeFileSync(join(work, "linked"), "same\n");
  linkSync(join(work, "linked"), join(work, "alias"));
  mkdirSync(join(work, "folder"));
  const start = 4_000_000;
  for (const paths of [["big"], ["alias"], ["folder"], ["src/*"], []]) {
    const tracker = startProgress(dir, work, paths, start, quota);
    const sample = sampleProgress(tracker, start + IDLE_STOP_MS, quota);
    assert.equal(sample.stop, false, paths.join(",") || "empty");
  }
});

test("parent symlink and injected swap disable idle stop", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), "nope\n");
  symlinkSync(outside, join(work, "sub"));
  const start = 5_000_000;
  const linked = startProgress(dir, work, ["sub/secret"], start, quota);
  const blocked = sampleProgress(linked, start + IDLE_STOP_MS, quota);
  assert.equal(blocked.stop, false);
  assert.equal(readApprovedFile(work, "sub/secret").observable, false);

  unlinkSync(join(work, "sub"));
  mkdirSync(join(work, "sub"));
  writeFileSync(join(work, "sub/secret"), "ok\n");
  let swapped = false;
  const tracker = startProgress(dir, work, ["sub/secret"], start, quota);
  assert.equal(tracker.blind, false);
  tracker.hook = () => {
    if (swapped) return;
    swapped = true;
    unlinkSync(join(work, "sub/secret"));
    rmSync(join(work, "sub"), { recursive: true });
    symlinkSync(outside, join(work, "sub"));
  };
  const after = sampleProgress(tracker, start + IDLE_STOP_MS, quota);
  assert.equal(swapped, true);
  assert.equal(after.stop, false);
  assert.match(after.record.state, /unobservable/);
});

test("finish writes progress outside work without file contents", (t) => {
  const { dir, work } = job();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(work, "note"), "secret-body\n");
  const tracker = startProgress(dir, work, ["note"], 6_000_000, quota);
  finishProgress(tracker, 6_000_100);
  const raw = readFileSync(join(dir, "progress.json"), "utf8");
  assert.equal(raw.includes("secret-body"), false);
  const saved = JSON.parse(raw);
  assert.equal(saved.state, "exit");
  assert.equal(typeof saved.startedAt, "number");
  assert.equal(typeof saved.changed, "number");
});
