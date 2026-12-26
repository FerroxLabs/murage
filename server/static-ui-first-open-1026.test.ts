// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// On Windows the first open of a freshly installed file can be slow (up to 0.4 s for one UI file in the trace, about 4.7 s for one app
// load). The server must not stand still for it: while one UI file is being read, every other request still gets its answer.
// The REAL server entry (server/index.ts) with MURAGE_STATIC_DIR at a temp ui folder. A pipe with no data yet stands in for the slow file.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

it.skipIf(process.platform === "win32")("the server answers other requests while a UI file is still being read", async () => {
  const home = mkdtempSync(join(tmpdir(), "murage-ui-first-open-")), data = join(home, "data"), staticDir = join(home, "static");
  mkdirSync(data); mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Packaged Murage</title>");
  const port = await freePortBlock([0, 1]);
  let child: ChildProcess | undefined, stderr = "";
  const get = (path: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, agent: false, headers: { accept: "*/*" } }, (res) => {
      let body = ""; res.setEncoding("utf8"); res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"]), body }));
    });
    req.on("error", reject); req.end();
  });
  try {
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: data, MURAGE_STATIC_DIR: staticDir, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: "ab".repeat(32), PATH: process.env.PATH };
    child = spawn(process.execPath, [join(root, "server/index.ts")], { windowsHide: true, cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr!.on("data", (c) => { stderr += c; });
    await expect.poll(async () => { if (child!.exitCode !== null) throw new Error(stderr); try { return (await get("/api/health")).status; } catch { return 0; } }, { timeout: 30000 }).toBe(200);

    const meanwhile: Record<string, string> = {}, served: Record<string, unknown> = {};
    // An asset, the app page itself, and an address inside the app, which falls back to the app page.
    for (const [path, file] of [["/assets/slow.js", "assets/slow.js"], ["/", "index.html"], ["/deep/route", "index.html"]] as const) {
      const pipe = join(staticDir, file);
      rmSync(pipe, { force: true });
      execFileSync("mkfifo", [pipe]);
      const slow = get(path);
      slow.catch(() => {}); // awaited below
      // This open succeeds only once the server has the file open for reading, so the read is under way from here on.
      let writer = -1;
      await expect.poll(() => { try { writer = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK); return true; } catch { return false; } }, { timeout: 10000 }).toBe(true);
      const health = get("/api/health").then((r) => `answered ${r.status}`);
      health.catch(() => {});
      meanwhile[path] = await Promise.race([health, new Promise<string>((resolve) => setTimeout(resolve, 5000, "stood still"))]);
      writeSync(writer, `body of ${path}`);
      closeSync(writer);
      served[path] = await slow;
      await health;
    }
    expect(meanwhile).toEqual({ "/assets/slow.js": "answered 200", "/": "answered 200", "/deep/route": "answered 200" });
    expect(served).toEqual({
      "/assets/slow.js": { status: 200, type: "text/javascript", body: "body of /assets/slow.js" },
      "/": { status: 200, type: "text/html", body: "body of /" },
      "/deep/route": { status: 200, type: "text/html", body: "body of /deep/route" },
    });
  } finally {
    if (child) await waitForExit(child, { signal: "SIGKILL" });
    await removeTempDir(home);
  }
}, 120_000);
