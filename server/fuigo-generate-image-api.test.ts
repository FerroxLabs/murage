// H132 preservation row on the booted server: with Fuigo's own picture tools at their Murage default (off), "make me a
// picture" on a Fuigo bot still works through Murage's own generate_image tool, reached the way real Fuigo offers it
// (search_tool, then use_tool), with the owner's card at Ask, and exactly one picture after the owner answers.
//
// Real Fuigo (FUIGO_REAL_ENGINE_BINARY), a fake Flux chat model, and a fetch hook in the server process that answers
// the Flux picture address with one picture and records it; every other https address is refused.
// HEADLESS ONLY: throwaway temp HOME, fixture port band, no network.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const binary = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const REAL = process.platform === "linux" && !!binary;
const PICTURE_ASK = "Make me a picture of a red apple.";
const HOLD_MS = 3000;

/** A 1024x1024 grey PNG, the size Murage asks Flux for, so no crop is needed. */
function picture(): string {
  const crc = (buf: Buffer) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, data: Buffer) => { const t = Buffer.from(type, "ascii"); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, sum]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1024, 0); ihdr.writeUInt32BE(1024, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc(1024 * 1025, 0x80); for (let y = 0; y < 1024; y++) raw[y * 1025] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

type Seen = { at: number; method: string; path: string; toolCall?: string; toolResult?: string };
const seen: Seen[] = [];
const offered: string[][] = [];
let flux: Server;
let fluxPort = 0;
let base = "";
let home = "";
let netLog = "";
let child: ChildProcess;
let desktopHeaders: Record<string, string> = {};
let stderr = "";
let qualified = "";
let levelFlags: Record<string, unknown> = {};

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

type Tool = { function?: { name?: string; parameters?: { required?: string[]; properties?: Record<string, { type?: string }> } }; name?: string };
const toolName = (t: Tool) => t.function?.name ?? t.name ?? "";
/** Arguments for a tool from its own schema: the string property gets `text`, an object property gets `object`. */
function argsFor(def: Tool | undefined, text: string, object?: Record<string, unknown>): Record<string, unknown> {
  const props = def?.function?.parameters?.properties ?? {};
  const required = def?.function?.parameters?.required ?? Object.keys(props);
  const args: Record<string, unknown> = {};
  for (const name of required) {
    const type = props[name]?.type;
    if (type === "object" && object) args[name] = object;
    else if (type === "string" || type === undefined) args[name] = /arg|input|param/i.test(name) && object ? JSON.stringify(object) : text;
  }
  if (object && !Object.values(args).some((v) => typeof v === "object" || (typeof v === "string" && v.startsWith("{")))) {
    const objectKey = Object.keys(props).find((k) => props[k]?.type === "object");
    if (objectKey) args[objectKey] = object;
  }
  return args;
}

/** The fake Flux model: search_tool for generate_image, then use_tool with the name it found, then an answer. */
async function handle(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = (req.url ?? "").split("?")[0]!;
  const row: Seen = { at: Date.now(), method: req.method ?? "", path };
  seen.push(row);
  if (req.method === "GET" && /\/models\/?$/.test(path)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    return;
  }
  const body = raw ? JSON.parse(raw) as { stream?: boolean; messages?: Array<{ role: string; content: unknown }>; tools?: Tool[] } : {};
  const messages = body.messages ?? [];
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const asked = messages[lastUser] && JSON.stringify(messages[lastUser]!.content).includes(PICTURE_ASK);
  const results = messages.slice(lastUser + 1).filter((m) => m.role === "tool");
  if (results.length) row.toolResult = JSON.stringify(results[results.length - 1]!.content).slice(0, 2000);
  if (!asked || results.length >= 2) { reply(res, body.stream === true, { content: "GENERATE_IMAGE_FIXTURE_DONE" }, "stop"); return; }
  const tools = body.tools ?? [];
  offered.push(tools.map(toolName));
  const call = (name: string, args: Record<string, unknown>) => {
    row.toolCall = name;
    reply(res, body.stream === true, { content: null, tool_calls: [{ id: `call_${name}_${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
  };
  if (results.length === 0) { call("search_tool", argsFor(tools.find((t) => toolName(t) === "search_tool"), "generate_image")); return; }
  // the name search_tool reported, e.g. <server>__generate_image
  const found = JSON.stringify(results[0]!.content).match(/[A-Za-z0-9_.-]*__generate_image\b/);
  qualified = found?.[0] ?? "generate_image";
  call("use_tool", argsFor(tools.find((t) => toolName(t) === "use_tool"), qualified, { prompt: "a red apple on a table", request_id: "red-apple-1" }));
}

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};
// the thread as the owner's app shows it: an engine permission card carries a display handle, Murage's image card its own request id
const threadMessages = async (threadId: string): Promise<any[]> => (await request("GET", `/api/threads/${threadId}/messages`)).body?.messages ?? [];
const openCard = async (threadId: string) => (await threadMessages(threadId)).find((m) => m.kind === "options" && m.card && !m.card.answered && !m.card.dismissed) ?? null;
const answer = (threadId: string, card: any) => request("POST", `/api/threads/${threadId}/respond`,
  card.requestHandle ? { requestHandle: card.requestHandle, action: "allow" } : { requestId: card.requestId, behavior: "allow" });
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
const imageUrls = () => (existsSync(netLog) ? readFileSync(netLog, "utf8") : "").split("\n").filter((u) => /\/v1\/images\//.test(u));
const generations = () => imageUrls().filter((u) => /\/v1\/images\/(generations|jobs)\b/.test(u));

describe.skipIf(!REAL)("H132 preservation: make me a picture on a booted Fuigo bot goes through Murage's generate_image (real Fuigo, fake Flux)", () => {
  let botId = "";
  beforeAll(async () => {
    flux = createServer((req, res) => { handle(req, res).catch(() => { try { res.writeHead(500).end(); } catch { /* closed */ } }); });
    flux.on("connect", (req, socket) => { seen.push({ at: Date.now(), method: "CONNECT", path: req.url ?? "" }); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    await new Promise<void>((r) => flux.listen(0, "127.0.0.1", () => r()));
    fluxPort = (flux.address() as { port: number }).port;
    const root = mkdtempSync(join(tmpdir(), "fuigo-generate-image-"));
    home = join(root, "home");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    netLog = join(root, "network.log");
    // the server's own calls to the Flux picture address get one picture; every other https call is refused and recorded
    const hook = join(root, "flux-picture-hook.mjs");
    writeFileSync(hook, `import fs from "node:fs";
const PNG = ${JSON.stringify(picture())}; const log = ${JSON.stringify(netLog)}; const original = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://")) return original(input, init);
  fs.appendFileSync(log, url + "\\n");
  if (/^https:\\/\\/api\\.fluxrouter\\.ai\\/v1\\/images\\/generations/.test(url)) {
    const frame = JSON.stringify({ type: "image_generation.completed", model: "flux-image", data: [{ b64_json: PNG }] });
    return Promise.resolve(new Response("data: " + frame + "\\n\\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
  }
  return Promise.reject(new Error("External network is refused in this fixture"));
};
`);
    writeFileSync(join(home, ".fuigo", "config.toml"), ['[model."flux-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${fluxPort}/v1"`,
      'name = "Fake Flux"', 'env_key = "FUIGO_API_KEY"', 'api_backend = "chat_completions"', ""].join("\n"));
    const proxy = `http://127.0.0.1:${fluxPort}`;
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        // Murage's default: no FUIGO_IMAGE_* here, so Fuigo's own picture tools are off
        fuigo: { driver: "fuigoAgent", config: { cli: binary, fullAuto: false },
          environment: { FUIGO_HOME: join(home, ".fuigo"), HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" } },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(hook).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
        // the desktop shape: Murage holds a Flux key; it pays for Murage's own pictures and is handed to the engine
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
    const created = await request("POST", "/api/bots", { name: "Picture Ask", modelSelection: { instanceId: "fuigo", model: "flux-fixture" } });
    expect(created.status, `setup: bot ${JSON.stringify(created.body)}`).toBe(201);
    botId = created.body.bot.id as string;
    expect((await request("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    // a new bot starts at Full access; the row is at Ask
    expect((await request("PATCH", `/api/bots/${botId}`, { settingsScope: "defaults", autoApprove: false, fullAccess: false })).status, "setup: Ask").toBe(200);
    const bot = (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId);
    levelFlags = { autoApprove: bot?.autoApprove, fullAccess: bot?.fullAccess, noLimits: bot?.noLimits, imageApproval: bot?.imageApproval };
  }, 120_000);

  afterAll(async () => {
    await stopFixtureServer(child);
    await new Promise<void>((r) => flux.close(() => r()));
    await removeTempDir(dirname(home));
  });

  it("Ask: search_tool, use_tool generate_image, Murage's image card, nothing sent while it is open, then one picture", async () => {
    const task = await request("POST", `/api/bots/${botId}/tasks`, { title: "picture" });
    expect(task.status, `setup: task ${JSON.stringify(task.body)}`).toBe(201);
    const threadId = task.body.task.threadId as string;
    const started = Date.now();
    expect((await request("POST", `/api/bots/${botId}/messages`, { threadId, text: PICTURE_ASK })).status).toBe(202);
    // every card the owner is shown, in order; the engine's use_tool card is answered, Murage's image card is held first
    const cards: Array<{ title: string; tool: string | null; reason: string | null; heldSent?: number }> = [];
    let imageCard: any = null;
    for (let guard = 0; guard < 4 && !imageCard; guard++) {
      const card = await poll(async () => (await openCard(threadId)) ?? ((Date.now() - started > 3000 && !(await taskBusy(botId, threadId))) ? "ended" as const : null), 120_000);
      if (!card || card === "ended") break;
      const row: (typeof cards)[number] = { title: card.card.title, tool: card.card.tool ?? null, reason: card.card.cardClass?.reason ?? null };
      cards.push(row);
      if (card.card.tool === "generate_image") {
        imageCard = card.card;
        await new Promise((r) => setTimeout(r, HOLD_MS));
        row.heldSent = generations().length;
      }
      expect((await answer(threadId, card.card)).status, `answer ${row.title}`).toBe(200);
    }
    await poll(async () => !(await taskBusy(botId, threadId)), 120_000);
    const messages = await threadMessages(threadId);
    const pictures = messages.flatMap((m) => (Array.isArray(m.attachments) ? m.attachments : []).filter((a: any) => /^image\//.test(String(a?.mime ?? ""))));
    if (process.env.FUIGO_IMAGE_TOOLS_OUT) writeFileSync(`${process.env.FUIGO_IMAGE_TOOLS_OUT}-generate_image.json`, JSON.stringify({ levelFlags, qualified, offered, imageUrls: imageUrls(), cards,
      seen: seen.filter((s) => s.at >= started).map((s) => ({ ...s, at: s.at - started })),
      messages: messages.map((m) => ({ kind: m.kind, role: m.role, text: String(m.text ?? "").slice(0, 300), tool: m.tool?.name, attachments: m.attachments, card: m.card ? { tool: m.card.tool, title: m.card.title, answered: m.card.answered } : undefined })) }, null, 1));
    expect(levelFlags, "setup: the bot is at Ask").toMatchObject({ autoApprove: false, fullAccess: false });
    // the engine reached Murage's tool the way real Fuigo offers it
    expect(offered[0], "Fuigo offers search_tool and use_tool").toEqual(expect.arrayContaining(["search_tool", "use_tool"]));
    expect(qualified, "search_tool named a generate_image tool").toMatch(/__generate_image$/);
    // Ask: Murage's image card is shown, and nothing went to the picture address while it was open
    expect(cards.find((c) => c.tool === "generate_image"), "Murage's image card").toEqual({ title: "Approve image generation", tool: "generate_image", reason: null, heldSent: 0 });
    // after the answer: exactly one picture request, and one picture in the conversation
    expect({ sent: generations().length, pictures: pictures.length }).toEqual({ sent: 1, pictures: 1 });
  }, 300_000);
});
