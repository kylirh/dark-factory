/** Zero-dependency headless browser screenshot capture for built web clients. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
};

function findBrowser(): string {
  if (process.env.FACTORY_BROWSER) return process.env.FACTORY_BROWSER;
  const macPaths = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const p of macPaths) if (existsSync(p)) return p;
  for (const name of ["google-chrome", "chromium", "chromium-browser"]) {
    const found = spawnSync("which", [name], { encoding: "utf8" });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  throw Error(
    "No headless browser found. Install Chrome/Chromium or set FACTORY_BROWSER.",
  );
}

export async function captureScreenshot(
  dir: string,
  name = "web.png",
): Promise<string> {
  const distDir = resolve(join(dir, "work", "apps", "web", "dist"));
  if (!existsSync(join(distDir, "index.html")))
    throw Error(
      "Missing built web client at " +
        distDir +
        ". Run check (npm run build:web) first.",
    );
  const browser = findBrowser();
  const outDir = join(dir, "screenshots");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, name);

  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split("?")[0];
    const rel = rawPath === "/" ? "index.html" : rawPath.replace(/^\/+/, "");
    const target = resolve(distDir, rel);
    if (
      (target !== distDir && !target.startsWith(distDir + "/")) ||
      !existsSync(target) ||
      statSync(target).isDirectory()
    ) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[extname(target)] ?? "application/octet-stream",
    });
    res.end(readFileSync(target));
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => ok());
  });
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/`;
    const code = await new Promise<number | null>((ok, fail) => {
      const child = spawn(
        browser,
        [
          "--headless=new",
          "--disable-gpu",
          "--user-data-dir=" + join(dir, "chrome-profile"),
          "--window-size=1280,720",
          "--virtual-time-budget=4000",
          "--screenshot=" + outPath,
          url,
        ],
        { stdio: "ignore" },
      );
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(Error("Screenshot capture timed out after 30s."));
      }, 30000);
      child.once("error", (err) => {
        clearTimeout(timer);
        fail(err);
      });
      child.once("close", (status) => {
        clearTimeout(timer);
        ok(status);
      });
    });
    if (code !== 0 || !existsSync(outPath) || statSync(outPath).size === 0)
      throw Error("Headless browser failed to write screenshot: " + outPath);
    return outPath;
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
}
