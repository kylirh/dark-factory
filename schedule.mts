/** One local calendar event for one immutable approval. No shell or polling. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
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

export function schedule(dir: string, stamp: string, at: number): void {
  const { label, folder, path, domain } = service(dir, stamp);
  const date = new Date(at);
  const codex = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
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
        dirname(codex),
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
