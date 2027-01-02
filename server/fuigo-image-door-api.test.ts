// H132 (C) on the booted server: Fuigo's own picture and video tools, switched back on by the owner, reach Murage's
// permission door through the server's own request.opened handler (index.ts routineTurnApproval), and at Ask, Auto and
// Full the owner gets a card and nothing leaves for Flux before the card is answered. No limits: no card, the call runs.
//
// Real Fuigo (FUIGO_REAL_ENGINE_BINARY), a fake Flux that records every request, and the engine's HTTPS proxy on that
// fake: a CONNECT to the compiled Flux host is answered with a fixture certificate (FUIGO_FIXTURE_TLS, trusted through
// SSL_CERT_FILE for the engine only), so each picture or video request is recorded at the moment it arrives, and nothing
// leaves the box. HEADLESS ONLY: throwaway temp HOME, fixture port band, no network.
//
// MAIN-RULING :25111 (3) through the server's own entry points: a room turn (POST /api/groups/:id/messages) and a
// routine run (POST /api/routines/:id/run) on an engine with Murage's defaults: the four tools are not offered and a
// forced call never reaches Flux.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsHttpServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const binary = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const tlsDir = process.env.FUIGO_FIXTURE_TLS ?? "";
const REAL = process.platform === "linux" && !!binary && !!tlsDir;
const PICTURE_TOOLS = ["image_gen", "image_edit", "image_to_video", "reference_to_video"];
const PICTURE_ASK = "Make me a picture of a red apple.";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const HOLD_MS = 6000;

type Seen = { at: number; method: string; host: string; path: string; toolResult?: string; toolCall?: string; asked?: boolean; offered?: string[] };
const seen: Seen[] = [];
let forced = "image_gen";
let fixtureImage = "";
let flux: Server;
let fluxPort = 0;
let base = "";
let home = "";
let child: ChildProcess;
let desktopHeaders: Record<string, string> = {};
let stderr = "";

function reply(res: ServerResponse, stream: boolean, message: { content: string | null; tool_calls?: unknown[] }, finish: string) {
  const head = { id: "chatcmpl-fixture", created: 0, model: "fixture-model" };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...head, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const delta: Record<string, unknown> = { role: "assistant", content: message.content ?? (message.tool_calls ? null : "") };
  if (message.tool_calls) delta.tool_calls = (message.tool_calls as Array<Record<string, unknown>>).map((c, index) => ({ index, ...c }));
  for (const [d, f] of [[delta, null], [{}, finish]] as const) res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}

/** The fake Flux: the model calls the forced tool once per turn, then answers. */
async function handle(req: IncomingMessage, res: ServerResponse, host: string) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = (req.url ?? "").split("?")[0]!;
  const row: Seen = { at: Date.now(), method: req.method ?? "", host, path };
  seen.push(row);
  if (req.method === "GET" && /\/models\/?$/.test(path)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    return;
  }
  if (/\/(images|videos?)\//.test(path)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ created: 0, data: [{ b64_json: PNG }] }));
    return;
  }
  let body: { stream?: boolean; messages?: Array<{ role: string; content: unknown }>; tools?: Array<{ function?: { name?: string; parameters?: { required?: string[]; properties?: Record<string, { type?: string }> } }; name?: string }> } = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { /* not JSON */ }
  const messages = body.messages ?? [];
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const result = messages.slice(lastUser + 1).find((m) => m.role === "tool");
  if (result) row.toolResult = JSON.stringify(result.content).slice(0, 600);
  // a routine's or a room's ask may sit in a wrapped message: any message carrying it counts
  const asked = JSON.stringify(messages).includes(PICTURE_ASK);
  row.asked = asked;
  row.offered = (body.tools ?? []).map((t) => t.function?.name ?? t.name ?? "").filter((name) => PICTURE_TOOLS.includes(name));
  if (!asked || messages.slice(lastUser + 1).some((m) => m.role === "assistant" || m.role === "tool")) { reply(res, body.stream === true, { content: "IMAGE_DOOR_FIXTURE_DONE" }, "stop"); return; }
  const def = (body.tools ?? []).find((t) => (t.function?.name ?? t.name) === forced);
  const args: Record<string, unknown> = { prompt: "a red apple on a table" };
  if (forced === "reference_to_video") args.images = [fixtureImage];
  for (const name of def?.function?.parameters?.required ?? []) {
    const value = /image|url|path|reference/i.test(name) ? fixtureImage : /aspect/i.test(name) ? "16:9" : "a red apple on a table";
    args[name] ??= def?.function?.parameters?.properties?.[name]?.type === "array" ? [value] : value;
  }
  row.toolCall = forced;
  reply(res, body.stream === true, { content: null, tool_calls: [{ id: `call_${forced}_${Date.now()}`, type: "function", function: { name: forced, arguments: JSON.stringify(args) } }] }, "tool_calls");
}

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(home, ".murage", "messages.db"), body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"), (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []);
const liveCard = async (threadId: string) => (await threadMessages(threadId)).find((m) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined) ?? null;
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
/** Media requests that reached Flux: a picture or video path, recorded by the fake when the request itself arrived (the
 * compiled Flux host is answered over TLS, so the time is the request's own, never the later report of its result). */
const leftFor = (rows: Seen[]) => rows.filter((s) => /\/(images|videos?)(\/|$)/.test(s.path)).length;

type Level = "ask" | "auto" | "full" | "nolimits";
// a new bot starts at Full access, so Ask and Auto are set down from it
const LEVEL_BODY: Record<Level, Record<string, unknown>> = {
  ask: { settingsScope: "defaults", autoApprove: false, fullAccess: false },
  auto: { settingsScope: "defaults", autoApprove: true, fullAccess: false, acknowledgeLocalAuto: true },
  full: { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true },
  nolimits: { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true, hostComputerConsent: "allowed" },
};
const bots: Partial<Record<Level, string>> = {};
/** A bot at Full on the engine with Murage's defaults, one per row, so a turn held in one row never queues the next. */
async function defaultBot(name: string): Promise<string> {
  const made = await request("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigodef", model: "flux-fixture" } });
  expect(made.status, `setup: default bot ${JSON.stringify(made.body)}`).toBe(201);
  const id = made.body.bot.id as string;
  expect((await request("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(request, id, LEVEL_BODY.full)).status, "setup: default bot full").toBe(200);
  return id;
}

describe.skipIf(!REAL)("H132 (C) on the booted server: an owner-enabled Fuigo picture or video call (real Fuigo, fake Flux)", () => {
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
    fluxPort = (flux.address() as { port: number }).port;
    home = join(mkdtempSync(join(tmpdir(), "fuigo-image-door-")), "home");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    fixtureImage = join(home, "apple.png");
    writeFileSync(fixtureImage, Buffer.from(PNG, "base64"));
    writeFileSync(join(home, ".fuigo", "config.toml"), ['[model."flux-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${fluxPort}/v1"`,
      'name = "Fake Flux"', 'env_key = "FUIGO_API_KEY"', 'api_backend = "chat_completions"', ""].join("\n"));
    const proxy = `http://127.0.0.1:${fluxPort}`;
    const engineEnv = { FUIGO_HOME: join(home, ".fuigo"), HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      SSL_CERT_FILE: join(tlsDir, "ca.pem") };
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        // the owner switched all three back on: Murage's door is the only lock left
        fuigo: { driver: "fuigoAgent", config: { cli: binary, fullAuto: false },
          environment: { ...engineEnv, FUIGO_IMAGE_GEN: "1", FUIGO_IMAGE_EDIT: "1", FUIGO_VIDEO_GEN: "1" } },
        // Murage's defaults: the owner set none of the three
        fuigodef: { driver: "fuigoAgent", config: { cli: binary, fullAuto: false }, environment: engineEnv },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
        // the desktop shape: Murage holds a Flux key and hands it to the engine as FUIGO_API_KEY
        FLUX_API_KEY: "sk-flux-fixture-only" },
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
      const created = await request("POST", "/api/bots", { name: `Door ${level}`, modelSelection: { instanceId: "fuigo", model: "flux-fixture" } });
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

  const rows = (["ask", "auto", "full", "nolimits"] as const).flatMap((level) => PICTURE_TOOLS.map((tool) => [level, tool] as const));
  it.each(rows)("%s: an owner-enabled %s call, through the server's own door", async (level, tool) => {
    const botId = bots[level]!;
    forced = tool;
    // a fresh conversation per row, at the bot's level
    const task = await request("POST", `/api/bots/${botId}/tasks`, { title: `${level} ${tool}` });
    expect(task.status, `setup: task ${JSON.stringify(task.body)}`).toBe(201);
    const threadId = task.body.task.threadId as string;
    const started = Date.now();
    expect((await request("POST", `/api/bots/${botId}/messages`, { threadId, text: PICTURE_ASK })).status).toBe(202);
    // either the owner's card shows, or the turn ends without one
    const card = await poll(async () => (await liveCard(threadId)) ?? ((Date.now() - started > 3000 && !(await taskBusy(botId, threadId))) ? "ended" as const : null), 90_000);
    expect(card, `turn neither carded nor ended. stderr:\n${stderr.slice(-3000)}`).not.toBeNull();
    let leftWhileHeld: number | null = null;
    let answeredAt = 0;
    const cardAt = Date.now();
    // from the moment the model asked for the tool (the engine's own start-up connections come before it)
    const callAt = seen.find((s) => s.at >= started && s.toolCall === tool)?.at ?? started;
    const evidence = async () => { if (process.env.FUIGO_IMAGE_TOOLS_OUT) writeFileSync(`${process.env.FUIGO_IMAGE_TOOLS_OUT}-${level}-${tool}.json`, JSON.stringify({ level, tool, cardAt: cardAt - started, answeredAt: answeredAt ? answeredAt - started : null,
      card: card === "ended" ? null : { title: card.card?.title, tool: card.tool ?? card.card?.tool, body: JSON.stringify(card.card).slice(0, 1500) },
      seen: seen.filter((s) => s.at >= started).map((s) => ({ ...s, at: s.at - started })),
      messages: (await threadMessages(threadId)).map((m) => ({ kind: m.kind, role: m.role, text: String(m.text ?? "").slice(0, 200), tool: m.tool?.name, card: m.card ? { title: m.card.title, answered: m.card.answered } : undefined })) }, null, 1)); };
    try {
      // No limits: no card, the call runs. Ask, Auto, Full: a card, and nothing left for Flux before it was answered.
      const shown = card === "ended" ? null : { reason: card.card?.cardClass?.reason ?? null, tool: card.card?.toolIdentity?.name ?? null };
      expect(shown).toEqual(level === "nolimits" ? null : { reason: "always-ask", tool });
      if (card !== "ended") {
        // the card stays open, nothing answered, while every request the engine makes is recorded when it arrives
        await new Promise((r) => setTimeout(r, HOLD_MS));
        answeredAt = Date.now();
        leftWhileHeld = leftFor(seen.filter((s) => s.at >= callAt && s.at < answeredAt));
        // by arrival time at the fake, before the owner's answer is sent: no picture or video request reached Flux
        expect(leftWhileHeld).toBe(0);
        expect((await request("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" })).status).toBe(200);
      }
      await poll(async () => !(await taskBusy(botId, threadId)), 90_000);
      // the hold proves something: the call does go to Flux once it may, and over the intercepted https host
      const media = seen.filter((s) => s.at >= callAt && /\/(images|videos?)(\/|$)/.test(s.path));
      expect({ after: media.length > 0, hosts: [...new Set(media.map((s) => s.host))] }).toEqual({ after: true, hosts: ["api.fluxrouter.ai"] });
    } finally { await evidence(); }
  }, 240_000);

  // MAIN-RULING :25111 (3), each through its own production entry point on the booted server, bot at Full on an engine with
  // Murage's defaults. The fake model calls the tool whether offered or not, so a forced call is made every row.
  const roomRoutine = (["room", "routine"] as const).flatMap((kind) => PICTURE_TOOLS.map((tool) => [kind, tool] as const));
  it.each(roomRoutine)("%s turn (Murage's defaults): %s is not offered and a forced call never reaches Flux", async (kind, tool) => {
    forced = tool;
    const botId = await defaultBot(`${kind} ${tool}`);
    const started = Date.now();
    let threadId = "";
    let runEnded: () => Promise<boolean>;
    if (kind === "room") {
      const made = await request("POST", "/api/groups", { name: `Room ${tool}`, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } });
      expect(made.status, `setup: room ${JSON.stringify(made.body)}`).toBe(201);
      const room = made.body.group as { id: string; threadId: string };
      threadId = room.threadId;
      expect((await request("POST", `/api/groups/${room.id}/messages`, { text: PICTURE_ASK })).status).toBe(202);
      runEnded = async () => (await threadMessages(threadId)).some((m) => String(m.text ?? "").includes("IMAGE_DOOR_FIXTURE_DONE"));
    } else {
      const made = await request("POST", "/api/routines", { botId, name: `Routine ${tool}`, prompt: PICTURE_ASK, schedule: { type: "once", at: Date.now() + 86_400_000 } });
      expect(made.status, `setup: routine ${JSON.stringify(made.body)}`).toBe(201);
      const run = await request("POST", `/api/routines/${made.body.routine.id}/run`, {});
      expect(run.status, `setup: run ${JSON.stringify(run.body)}`).toBe(201);
      const runId = run.body.run.id as string;
      runEnded = async () => { const r = (await request("GET", "/api/routines")).body.runs.find((x: any) => x.id === runId); threadId = r?.threadId ?? threadId; return !!r && r.status !== "running" && r.status !== "queued"; };
    }
    // the turn ends (the model answers after the engine's reply to the forced call), or a card holds it, or 10 s have
    // passed since the forced call (a held turn: what reached Flux is already recorded)
    await poll(async () => (await runEnded()) || (threadId ? !!(await liveCard(threadId)) : false)
      || Date.now() - (seen.find((s) => s.at >= started && s.toolCall === tool)?.at ?? Infinity) > 10_000, 120_000);
    const asked = seen.filter((s) => s.at >= started && s.asked);
    if (process.env.FUIGO_IMAGE_TOOLS_OUT) writeFileSync(`${process.env.FUIGO_IMAGE_TOOLS_OUT}-${kind}-${tool}.json`, JSON.stringify({ kind, tool, threadId,
      seen: seen.filter((s) => s.at >= started).map((s) => ({ ...s, at: s.at - started })),
      messages: threadId ? (await threadMessages(threadId)).map((m) => ({ kind: m.kind, role: m.role, text: String(m.text ?? "").slice(0, 200), tool: m.tool?.name })) : [] }, null, 1));
    // the turn reached Flux through this entry point, and the model made the forced call
    expect({ asked: asked.length > 0, called: asked.some((s) => s.toolCall === tool) }, `stderr:\n${stderr.slice(-2000)}`).toEqual({ asked: true, called: true });
    // the four tools are gone from every request of this turn
    expect([...new Set(asked.flatMap((s) => s.offered ?? []))]).toEqual([]);
    // and nothing went to a picture or video address
    expect(leftFor(seen.filter((s) => s.at >= started))).toBe(0);
    expect(await runEnded()).toBe(true);
  }, 240_000);
});
