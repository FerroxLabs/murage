// SR23 (QUESTION n4:21536, MAIN-RULING :21566, ledger SR23; ASTRA a3daca8cbf pass 2 High): nothing in production spawns the
// headlessBrowser proxy, so its standalone runner (runHeadlessBrowserProxy and the argv self-start) and its spawned-proxy role are
// removed; drivers/headless-browser-proxy.ts keeps only the engine child the harness drives (startHeadlessEngine).
// Entry point: the module executed as a script, the way a spawned proxy is started (node <file>), with a full control env and a
// loopback control server. red-at-79d64150d2: the runner answered tools/call by reading its authority from
// GET /api/internal/headless-browser on the control URL.
// r44 (self-review High 2 at 9e402268af): the CDP target guard (drivers/headless-target-guard.ts) was started only by that runner,
// so it goes too. Entry point: the shipped server's module graph, built by the release bundler (esbuild, as scripts/bundle-server.mjs)
// from server/index.ts. red-at-79d64150d2: the live engine module (headless-browser-proxy.ts) imported the guard into it.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { SPAWNED_PROXY_FILES } from "../shared/spawned-proxies.mjs";

const MODULE = fileURLToPath(new URL("./drivers/headless-browser-proxy.ts", import.meta.url));

it("SR23 the headless browser module run as a script starts no proxy: no authority read reaches the control route", async () => {
  const hits: string[] = [];
  const control = createServer((req, res) => {
    hits.push(`${req.method} ${new URL(req.url!, "http://127.0.0.1").pathname}`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ held: false, spec: { command: "/fixture/engine", args: [], env: {} } }));
  });
  await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
  const home = mkdtempSync(join(tmpdir(), "sr23-runner-"));
  try {
    const child = spawn(process.execPath, ["--experimental-strip-types", MODULE], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: process.env.PATH, HOME: home, MURAGE_DATA_DIR: home, NODE_ENV: "test",
        MURAGE_CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}`, MURAGE_CONTROL_TOKEN: "fixture-token",
        MURAGE_BOT_ID: "fixture-bot", MURAGE_THREAD_ID: "fixture-thread" },
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.stdin.on("error", () => {});
    // A tool call first: a runner reads its authority before it answers (an initialize reply would need a bound release first).
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } }) + "\n");
    // Give a runner time to read its authority before stdin ends (base: the GET lands within milliseconds).
    await new Promise((resolve) => setTimeout(resolve, 1500));
    child.stdin.end();
    const code = await Promise.race([exited, new Promise<"alive">((resolve) => setTimeout(() => resolve("alive"), 8000))]);
    if (code === "alive") child.kill("SIGKILL");
    expect(hits, "a headless proxy runner read its authority from the control route").toEqual([]);
    // The module itself still loads and exits cleanly (an import failure would also show no hits).
    expect(code).toBe(0);
  } finally { control.close(); }
}, 20_000);

it("SR23 the spawned-proxy registry has no headlessBrowser role", () => {
  expect(Object.keys(SPAWNED_PROXY_FILES), "a launcher could still resolve the removed headless proxy").not.toContain("headlessBrowser");
  expect(Object.values(SPAWNED_PROXY_FILES), "a role under another name still points at the removed proxy").not.toContain("drivers/headless-browser-proxy");
});

it("SR23 the shipped server bundles no CDP target guard: nothing the server loads can start it", async () => {
  const server = fileURLToPath(new URL(".", import.meta.url));
  const { metafile } = await build({
    entryPoints: [join(server, "index.ts")], bundle: true, platform: "node", format: "esm", target: "node20",
    write: false, metafile: true, packages: "external", logLevel: "silent", outdir: join(tmpdir(), "sr23-bundle"),
  });
  const inputs = Object.keys(metafile.inputs);
  // Positive control: the live engine module (imported by the browser engine, native relay and host computer) is in the graph.
  expect(inputs).toContain("server/drivers/headless-browser-proxy.ts");
  expect(inputs.filter((file) => file.endsWith("headless-target-guard.ts")), "the server still loads the headless CDP target guard").toEqual([]);
}, 120_000);
