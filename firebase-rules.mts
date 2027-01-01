/** Print complete rules for a dedicated, otherwise empty Realtime Database. */
import { pathToFileURL } from "node:url";
const n = (max = 9007199254740991, min = 0) => ({
  ".validate": `newData.isNumber() && newData.val() >= ${min} && newData.val() <= ${max}`,
});
const bool = { ".validate": "newData.isBoolean()" };
const text = (pattern: string) => ({
  ".validate": `newData.isString() && newData.val().matches(/^${pattern}$/)`,
});
function shape(fields: Record<string, unknown>) {
  return {
    ".validate":
      "newData.hasChildren([" +
      Object.keys(fields)
        .map((s) => "'" + s + "'")
        .join(",") +
      "])",
    ...fields,
    $other: { ".validate": false },
  };
}
const quota = shape({
  weekly: n(100, -1),
  fiveHour: n(100, -1),
  tokens: n(),
  calls: n(),
  at: n(),
  partial: bool,
  held: bool,
});
const job = shape({
  project: text("(war|factory)"),
  issue: n(),
  title: text("[A-Za-z0-9 .-]{1,80}"),
  status: text(
    "(active|queued|scheduled|ready|verified-merged|applied|review-hold|blocked|stale|prepared|skipped|parked|contradictory|unverified-merge)",
  ),
  reason: text("(checkout|score|balance|checks)?"),
  at: n(),
  started: n(),
  due: n(),
  changed: n(),
  provider: text("(codex|claude|gemini|grok)?"),
  model: text("[a-z0-9.-]{0,40}"),
  sha: text("([a-f0-9]{40})?"),
  tokens: n(),
  partial: bool,
});
export function rules(uid: string) {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(uid))
    throw Error("Use the publisher account UID");
  return {
    rules: {
      ".read": false,
      ".write": false,
      factory: {
        ".read": true,
        ".write": `auth != null && auth.uid === '${uid}' && newData.exists()`,
        ".validate":
          "newData.hasChildren(['version','generatedAt','providers'])",
        version: { ".validate": "newData.val() === 1" },
        generatedAt: {
          ".validate":
            "newData.isNumber() && newData.val() > now - 300000 && newData.val() < now + 300000 && (!data.exists() || newData.val() > data.val())",
        },
        providers: shape({
          codex: quota,
          claude: quota,
          gemini: quota,
          grok: quota,
        }),
        jobs: {
          ".validate": "newData.hasChildren()",
          $i: {
            ...job,
            ".validate":
              "$i.matches(/^([0-9]|[1-4][0-9])$/) && " + job[".validate"],
          },
        },
        next: {
          ".validate": "newData.hasChildren()",
          $i: {
            ".validate":
              "$i.matches(/^[0-4]$/) && newData.isNumber() && newData.val() > 0 && newData.val() < 10000000",
          },
        },
        $other: { ".validate": false },
      },
    },
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(rules(process.argv[2] ?? ""), null, 2));
