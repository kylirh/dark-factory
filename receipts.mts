/** Reuse completed-job accounting without keeping per-job directories. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface Receipt {
  id: string;
  commit: string;
  at: number;
  issue: string;
  url: string;
  goal: string;
  starts: number[];
  usage: string[];
  provider: string;
  model: string;
  rationale: string;
}
export function receipts(root: string): Receipt[] {
  const file = join(root, "history.jsonl");
  if (!existsSync(file)) return [];
  const seen = new Set<string>(),
    out: Receipt[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const { id, at, commit, receipt: r, applied } = JSON.parse(line);
      if (
        !r ||
        applied !== true ||
        typeof id !== "string" ||
        !/^[a-z0-9-]+$/.test(id) ||
        !Number.isSafeInteger(at) ||
        typeof commit !== "string" ||
        !/^[a-f0-9]{40}$/.test(commit) ||
        seen.has(commit) ||
        existsSync(join(root, id, "job.json"))
      )
        continue;
      if (
        !/^https:\/\/github\.com\/kylirh\/dark-war\/pull\/[1-9]\d*$/.test(
          r.url,
        ) ||
        !Array.isArray(r.starts) ||
        !r.starts.every(Number.isSafeInteger) ||
        !Array.isArray(r.usage) ||
        !r.usage.every((u: unknown) => typeof u === "string")
      )
        continue;
      seen.add(commit);
      out.push({ ...r, id, at, commit });
    } catch {
      /* Skip a torn append. */
    }
  }
  return out;
}
