import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

function publish(file: string, value: unknown, exclusive: boolean): void {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value, null, 2), {
    flag: "wx",
    mode: 0o600,
  });
  try {
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    if (exclusive || existsSync(temp)) unlinkSync(temp);
  }
}

export function writeJson(file: string, value: unknown): void {
  publish(file, value, false);
}

export function acquire(root: string): () => void {
  mkdirSync(root, { recursive: true });
  const lock = join(root, ".checking");
  publish(lock, { pid: process.pid, at: Date.now() }, true);
  return () => unlinkSync(lock);
}
