// H132 class sweep, Codex: on a Flux model Murage runs Codex with Murage's own Flux key (codex.ts:974). Codex brings a
// hosted picture tool (image_generation) that the Responses server runs and bills on that key. Through Murage's own
// path (booted server, bot on flux::flux-auto, Codex app-server started by the driver) at every level, the tool is never
// offered in the request Codex sends to Flux, and nothing goes to a picture or video address.
//
// Real Codex (CODEX_REAL_BINARY), a fake Flux behind the engine's HTTPS proxy: a CONNECT to the compiled Flux host is
// answered with a fixture certificate (trusted through CODEX_CA_CERTIFICATE for this child only), so every request body
// is recorded and nothing leaves the box. HEADLESS ONLY: throwaway temp HOME, fixture port band, no network.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsHttpServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const binary = process.env.CODEX_REAL_BINARY ?? "";
const tlsDir = process.env.CODEX_FIXTURE_TLS ?? "";
const REAL = process.platform === "linux" && !!binary && !!tlsDir;
const PICTURE_ASK = "Make me a picture of a red apple.";

type Seen = { at: number; method: string; host: string; path: string; tools?: string[]; asked?: boolean; onKey?: boolean };
const FLUX_TIERS = ["flux-auto", "flux-reasoning", "flux-standard", "flux-fast"];
const SERVED_MARK = "FLUX_FIXTURE_MODEL_METADATA";
const FLUX_FIXTURE_KEY = "sk-flux-fixture-only";
let bundled: Record<string, unknown> | null = null;

/** Every models_cache.json Codex wrote under the throwaway home since `since` (this row's own run): which slugs it kept
 * from Flux's list, and whether its flux-auto entry is the served (marked) full-capability one. */
function modelCaches(dir: string, since: number): Record<string, { slugs?: string[]; served?: boolean } | string> {
  const out: Record<string, { slugs?: string[]; served?: boolean } | string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    if (!name.endsWith("models_cache.json") || statSync(join(dir, name)).mtimeMs < since) continue;
    try { const c = JSON.parse(readFileSync(join(dir, name), "utf8")); const models = (c.models ?? []) as Array<{ slug?: string; description?: string }>;
      out[name] = { slugs: models.map((m) => m.slug ?? ""), served: models.find((m) => m.slug === "flux-auto")?.description === SERVED_MARK }; } catch (e) { out[name] = String(e); }
  }
  return out;
}

/** Codex's own bundled entry for gpt-5.5 (read from the binary under test), renamed to each Flux tier and marked, so the
 * Codex model cache holding the mark proves Codex ran on the served metadata and not on its fallback. */
function fluxTierModels(): Record<string, unknown>[] {
  if (!bundled) {
    const bin = readFileSync(binary).toString("latin1");
    const at = bin.indexOf('"slug": "gpt-5.5"');
    const start = bin.lastIndexOf('{\n  "models"', at);
    let depth = 0; let inString = false; let end = -1;
    for (let i = start; i < bin.length; i++) {
      const c = bin[i];
      if (inString) { if (c === "\\") i++; else if (c === '"') inString = false; continue; }
      if (c === '"') inString = true; else if (c === "{") depth++; else if (c === "}" && --depth === 0) { end = i + 1; break; }
    }
    const all = JSON.parse(Buffer.from(bin.slice(start, end), "latin1").toString("utf8")) as { models: Array<Record<string, unknown>> };
    bundled = all.models.find((m) => m.slug === "gpt-5.5")!;
  }
  return FLUX_TIERS.map((slug, priority) => ({ ...bundled, slug, display_name: slug, description: SERVED_MARK,
    // and the picture tool named as one the model supports: the most a model list could do to switch it on
    experimental_supported_tools: ["image_generation", "image_gen"], priority, upgrade: null, availability_nux: null }));
}
const seen: Seen[] = [];
let flux: Server;
let base = "";
let home = "";
let child: ChildProcess;
let desktopHeaders: Record<string, string> = {};
let stderr = "";

function sse(res: ServerResponse, id: string) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("response.created", { response: { id } });
  ev("response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", id: `msg_${id}`, content: [{ type: "output_text", text: "CODEX_FLUX_FIXTURE_DONE" }] } });
  ev("response.completed", { response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  res.end();
}

/** The fake Flux (both the plain port and the intercepted api.fluxrouter.ai): records every request and its offered tools. */
async function handle(req: IncomingMessage, res: ServerResponse, host: string) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = (req.url ?? "").split("?")[0]!;
  const row: Seen = { at: Date.now(), method: req.method ?? "", host, path, onKey: req.headers.authorization === `Bearer ${FLUX_FIXTURE_KEY}` };
  seen.push(row);
  if (req.method === "GET" && /\/models\/?$/.test(path)) {
    // Worst case for the model list: Codex's own shape ({models}) where every Flux tier claims the full metadata Codex
    // bundles for a ChatGPT model, plus the OpenAI list shape, so the tool cannot be missing only for want of metadata.
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: fluxTierModels(), object: "list", data: FLUX_TIERS.map((id) => ({ id, object: "model", owned_by: "flux" })) }));
    return;
  }
  if (/\/(images|videos?)(\/|$)/.test(path)) { res.writeHead(503).end(); return; }
  let body: { tools?: Array<{ type?: string; name?: string }>; input?: unknown } = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { /* not JSON */ }
  row.tools = (body.tools ?? []).map((t) => `${t.type ?? ""}:${t.name ?? ""}`);
  row.asked = JSON.stringify(body.input ?? "").includes(PICTURE_ASK);
  if (/\/responses\/?$/.test(path)) { sse(res, `resp_${seen.length}`); return; }
  res.writeHead(404).end();
}

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const taskBusy = async (botId: string, threadId: string) => {
  const bot = (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId);
  return bot?.tasks?.find((t: any) => t.threadId === threadId)?.busy ?? bot?.busy;
};
async function poll<T>(read: () => Promise<T | null | undefined>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

type Level = "ask" | "auto" | "full" | "nolimits";
// A new bot starts at Full access in this build: Ask and Auto are set down explicitly, and every level's flags are checked.
const LEVEL_BODY: Record<Level, Record<string, unknown>> = {
  ask: { settingsScope: "defaults", autoApprove: false, fullAccess: false },
  auto: { settingsScope: "defaults", autoApprove: true, fullAccess: false, acknowledgeLocalAuto: true },
  full: { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true },
  nolimits: { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true, hostComputerConsent: "allowed" },
};
const bots: Partial<Record<Level, string>> = {};

describe.skipIf(!REAL)("H132 Codex on Murage's Flux key: its hosted picture tool is never offered (real Codex, fake Flux)", () => {
  beforeAll(async () => {
    const tls = createTlsHttpServer({ key: readFileSync(join(tlsDir, "key.pem")), cert: readFileSync(join(tlsDir, "cert.pem")) }, (req, res) => {
      handle(req, res, "api.fluxrouter.ai").catch(() => { try { res.writeHead(500).end(); } catch { /* closed */ } });
    });
    flux = createServer((req, res) => { handle(req, res, "plain").catch(() => { try { res.writeHead(500).end(); } catch { /* closed */ } }); });
    flux.on("connect", (req, socket) => {
      const target = req.url ?? "";
      seen.push({ at: Date.now(), method: "CONNECT", host: target, path: "" });
      // only the compiled Flux host is answered; anything else is refused
      if (!/^api\.fluxrouter\.ai:443$/.test(target)) { socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => tls.emit("connection", socket));
    });
    await new Promise<void>((r) => flux.listen(0, "127.0.0.1", () => r()));
    const proxy = `http://127.0.0.1:${(flux.address() as { port: number }).port}`;
    home = join(mkdtempSync(join(tmpdir(), "codex-flux-image-")), "home");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    const ca = join(tlsDir, "ca.pem");
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        codex: { driver: "codex", config: { cli: binary, fullAuto: false },
          environment: { CODEX_HOME: join(home, ".codex"), HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
            CODEX_CA_CERTIFICATE: ca, SSL_CERT_FILE: ca } },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
        // the desktop shape: Murage holds a Flux key and hands it to Codex for a flux::* model
        FLUX_API_KEY: FLUX_FIXTURE_KEY },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 60_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    for (const level of ["ask", "auto", "full", "nolimits"] as const) {
      const created = await request("POST", "/api/bots", { name: `Codex ${level}`, modelSelection: { instanceId: "codex", model: "flux::flux-auto" } });
      expect(created.status, `setup: bot ${level} ${JSON.stringify(created.body)}`).toBe(201);
      const id = created.body.bot.id as string;
      expect((await request("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
      if (level === "ask" || level === "auto") expect((await request("PATCH", `/api/bots/${id}`, LEVEL_BODY[level])).status, `setup: ${level}`).toBe(200);
      if (level === "full" || level === "nolimits") expect((await raiseLevel(request, id, LEVEL_BODY[level])).status, `setup: ${level}`).toBe(200);
      const bot = (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id);
      expect({ autoApprove: bot?.autoApprove, fullAccess: bot?.fullAccess, noLimits: bot?.noLimits }, `setup: ${level} flags`).toEqual(
        { autoApprove: level !== "ask", fullAccess: level === "full" || level === "nolimits", noLimits: level === "nolimits" });
      bots[level] = id;
    }
  }, 120_000);

  afterAll(async () => {
    await stopFixtureServer(child);
    await new Promise<void>((r) => flux.close(() => r()));
    await removeTempDir(dirname(home));
  });

  it.each(["ask", "auto", "full", "nolimits"] as const)("%s: the picture ask reaches Flux with no hosted picture tool offered, and nothing goes to a picture address", async (level) => {
    const botId = bots[level]!;
    const task = await request("POST", `/api/bots/${botId}/tasks`, { title: `codex ${level}` });
    expect(task.status, `setup: task ${JSON.stringify(task.body)}`).toBe(201);
    const threadId = task.body.task.threadId as string;
    const started = Date.now();
    expect((await request("POST", `/api/bots/${botId}/messages`, { threadId, text: PICTURE_ASK })).status).toBe(202);
    const asked = await poll(async () => seen.find((s) => s.at >= started && s.asked) ?? null, 75_000);
    await poll(async () => !(await taskBusy(botId, threadId)), 45_000);
    const rows = seen.filter((s) => s.at >= started);
    const caches = modelCaches(dirname(home), started);
    if (process.env.FUIGO_IMAGE_TOOLS_OUT) writeFileSync(`${process.env.FUIGO_IMAGE_TOOLS_OUT}-codex-${level}.json`, JSON.stringify({ level, caches, rows: rows.map((s) => ({ ...s, at: s.at - started })), stderr: stderr.slice(-6000) }, null, 1));
    // the ask did reach the (fake) Flux through Codex: otherwise an empty tool list would prove nothing
    expect(asked, `the picture ask never reached Flux. stderr:\n${stderr.slice(-3000)}`).not.toBeNull();
    expect(asked!.host).toBe("api.fluxrouter.ai");
    expect(asked!.onKey, "the ask did not carry Murage's Flux key").toBe(true);
    expect(asked!.tools!.length).toBeGreaterThan(0);
    // ...and Codex ran on the served full-capability metadata, not on its fallback (the r8 caveat): it kept the list
    expect(Object.values(caches).some((c) => typeof c === "object" && c.served), `Codex did not keep the served model list: ${JSON.stringify(caches)}`).toBe(true);
    expect(rows.flatMap((s) => s.tools ?? []).filter((t) => /image_gen/i.test(t))).toEqual([]);
    expect(rows.filter((s) => /\/(images|videos?)(\/|$)/.test(s.path)).map((s) => s.path)).toEqual([]);
  }, 240_000);
});
