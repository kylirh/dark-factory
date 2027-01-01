#!/usr/bin/env node
/** Independent outbound-only Firebase publisher. No builder depends on this process. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  lstatSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { writeJson } from "./lock.mts";
import { snapshotForWeb } from "./public-feed.mts";
const base = import.meta.dirname,
  runs = join(base, "runs"),
  home = join(homedir(), ".config/dark-factory"),
  config = join(home, "publisher.json");
const label = "local.dark-factory.publisher";
const site = join(base, "../kylirh.github.io/public/factory-source.json");
type Config = { url: string; key: string; refresh: string; uid: string };
type Feed = ReturnType<typeof snapshotForWeb>;
export function database(input: string) {
  const url = input.trim().replace(/\/$/, "");
  if (
    !/^https:\/\/[a-z0-9-]+(?:\.firebaseio\.com|\.[a-z0-9-]+\.firebasedatabase\.app)$/.test(
      url,
    )
  )
    throw Error("Invalid database origin");
  return url;
}
async function request(
  url: string,
  method: string,
  body: string,
  send = fetch,
) {
  const r = await send(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": url.startsWith("https://securetoken.googleapis.com/")
        ? "application/x-www-form-urlencoded"
        : "application/json",
    },
    body,
  });
  if (!r.ok) throw Error("HTTP " + r.status);
  return r;
}
export function uploader(c: Config, save: (c: Config) => void, send = fetch) {
  const url = database(c.url);
  let expires = 0,
    token = "";
  return async (feed: Feed) => {
    const payload = JSON.stringify(feed);
    if (Buffer.byteLength(payload) > 40000) throw Error("Oversized feed");
    if (Date.now() >= expires) {
      const result = await request(
        "https://securetoken.googleapis.com/v1/token?key=" +
          encodeURIComponent(c.key),
        "POST",
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: c.refresh,
        }).toString(),
        send,
      );
      const auth = await result.json();
      if (auth.user_id !== c.uid || !auth.id_token || !auth.refresh_token)
        throw Error("Invalid publisher identity");
      if (c.refresh !== auth.refresh_token) {
        c.refresh = auth.refresh_token;
        save(c);
      }
      token = auth.id_token;
      expires = Date.now() + 3000000;
    }
    try {
      await request(
        url + "/factory.json?print=silent&auth=" + encodeURIComponent(token),
        "PUT",
        payload,
        send,
      );
    } catch (e) {
      expires = 0;
      throw e;
    }
  };
}
function connect() {
  const s = lstatSync(config);
  if (!s.isFile() || s.mode & 0o077 || s.uid !== process.getuid!())
    throw Error("Private config required");
  const c: Config = JSON.parse(readFileSync(config, "utf8"));
  return {
    url: database(c.url),
    upload: uploader(c, (c) => writeJson(config, c)),
  };
}
export function delivery(upload: (feed: Feed) => Promise<void>) {
  let previous = "",
    sent = 0;
  return async (feed: Feed) => {
    const key = JSON.stringify({ ...feed, generatedAt: 0 });
    if (
      feed.generatedAt <= sent ||
      (key === previous && feed.generatedAt - sent < 300000)
    )
      return;
    await upload(feed);
    previous = key;
    sent = feed.generatedAt;
  };
}
function monitor() {
  const publish = delivery(connect().upload);
  const watchers = new Map<string, FSWatcher>();
  let pending = false,
    busy = false,
    next = 0,
    delay = 10000,
    timer: NodeJS.Timeout | undefined;
  function signal() {
    pending = true;
    if (!busy && !timer)
      timer = setTimeout(tick, Math.max(500, next - Date.now()));
  }
  function observe(dir: string) {
    if (watchers.has(dir)) return;
    const w = watch(dir, (_, name) => {
      if (
        !name ||
        (!name.includes(".") && dir === runs) ||
        /^(job|progress|routing|backlog|quota-after|public-balances|refinement|batch)\.json$|^(calls|quota|outcomes)\.jsonl$|^(usage|overnight)\.log$|^integration-result\.txt$|^\.checking$/.test(
          name,
        )
      )
        signal();
    });
    w.on("error", () => {
      w.close();
      watchers.delete(dir);
    });
    watchers.set(dir, w);
  }
  async function tick() {
    timer = undefined;
    busy = true;
    pending = false;
    try {
      observe(runs);
      for (const [path, w] of watchers)
        if (!existsSync(path)) {
          w.close();
          watchers.delete(path);
        }
      for (const d of readdirSync(runs, { withFileTypes: true }))
        if (d.isDirectory() && existsSync(join(runs, d.name, "job.json")))
          observe(join(runs, d.name));
      await publish(snapshotForWeb());
      delay = 10000;
    } catch {
      console.error(
        new Date().toISOString(),
        "Publish unavailable. Check connectivity, credentials and database rules.",
      );
      pending = true;
      delay = Math.min(delay * 2, 300000);
    } finally {
      next = Date.now() + delay;
      busy = false;
      if (pending) signal();
    }
  }
  setInterval(signal, 60000);
  signal();
}
// Only the public database origin belongs in the static website.
function deployOrigin(url: string) {
  const cwd = join(base, "../kylirh.github.io");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", timeout: 60000 }).trim();
  const path = "public/factory-source.json";
  if (
    !/^https:\/\/github\.com\/kylirh\/kylirh\.github\.io(?:\.git)?$/.test(
      git("remote", "get-url", "--push", "origin"),
    ) ||
    git("branch", "--show-current") !== "main" ||
    git("rev-parse", "HEAD") !==
      git("ls-remote", "origin", "refs/heads/main").split("\t")[0] ||
    git("status", "--porcelain", "--", path) ||
    git("diff", "--cached", "--name-only")
  )
    throw Error("Website not clean and current");
  writeJson(site, { url: database(url) });
  if (!git("status", "--porcelain", "--", path)) return;
  git(
    "commit",
    "--only",
    "-m",
    "Connect the public dashboard to the live factory feed",
    "--",
    path,
  );
  git("push", "origin", "HEAD:refs/heads/main");
}
async function setup() {
  if (!process.stdin.isTTY) throw Error("Terminal required");
  const terminal = createInterface({
    input: process.stdin,
    output: new Writable({
      write(_c, _e, done) {
        done();
      },
    }),
    terminal: true,
  });
  async function ask(q: string) {
    process.stdout.write(q + " (hidden) ");
    const a = await terminal.question("");
    console.log();
    return a;
  }
  let c: Config;
  try {
    const url = database(await ask("Database URL"));
    const key = (await ask("Firebase Web API key")).trim();
    const email = (await ask("Publisher email")).trim(),
      password = await ask("Publisher password");
    const login = await request(
      "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" +
        encodeURIComponent(key),
      "POST",
      JSON.stringify({ email, password, returnSecureToken: true }),
    );
    const auth = await login.json();
    if (!auth.localId || !auth.refreshToken) throw Error("Login failed");
    c = { url, key, refresh: auth.refreshToken, uid: auth.localId };
  } finally {
    terminal.close();
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const feed = snapshotForWeb();
  await uploader(c, () => {})(feed);
  const response = await fetch(c.url + "/factory.json", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || (await response.json())?.generatedAt !== feed.generatedAt)
    throw Error("Public read failed");
  writeJson(config, c);
  const folder = join(homedir(), "Library/LaunchAgents"),
    file = join(folder, label + ".plist");
  mkdirSync(folder, { recursive: true });
  const domain = "gui/" + process.getuid!();
  const run = (...args: string[]) =>
    execFileSync("/bin/launchctl", args, { stdio: "ignore" });
  try {
    run("bootout", domain + "/" + label);
  } catch {
    /* first installation */
  }
  writeJson(file, {
    Label: label,
    ProgramArguments: [process.execPath, join(base, "publish.mts"), "watch"],
    WorkingDirectory: base,
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 60,
    StandardErrorPath: join(runs, "publisher.log"),
  });
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", file]);
  run("bootstrap", domain, file);
  if (process.argv[3] === "--deploy") {
    console.log(
      "Mac publisher installed. Deploying public database URL to the website.",
    );
    deployOrigin(c.url);
    console.log("Website connected. Allow GitHub Pages time to deploy.");
    return;
  }
  writeJson(site, { url: c.url });
  console.log(
    "Public read verified and Mac publisher installed. Deploy public/factory-source.json from the website repository.",
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    switch (process.argv[2]) {
      case "setup":
        await setup();
        break;
      case "watch":
        monitor();
        break;
      case "once":
        await connect().upload(snapshotForWeb());
        break;
      case "balances": {
        const { balances } = await import("./quota.mts");
        const values = await balances();
        writeJson(join(runs, "public-balances.json"), {
          at: Date.now(),
          values,
        });
        break;
      }
      default:
        console.log("Usage: node publish.mts setup | once | watch | balances");
    }
  } catch (e) {
    console.error(
      "Publisher stopped. Check setup, database URL, credentials, rules and installation.",
      e instanceof Error && /^HTTP \d{3}$/.test(e.message) ? e.message : "",
    );
    process.exitCode = 1;
  }
}
