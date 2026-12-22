// H132 (MAIN-RULING, 1.0.26): Fuigo brings its own image_gen, image_edit, image_to_video and reference_to_video tools. A
// call to one makes a picture on the turn's key outside Murage's own generate_image (its card, its per-turn ask-again
// limit and the owner's Images setting). Murage starts every Fuigo bot with FUIGO_IMAGE_GEN=0, FUIGO_IMAGE_EDIT=0 and
// FUIGO_VIDEO_GEN=0 unless the owner set the name on the engine.
// Opt-in: a real Fuigo engine (FUIGO_REAL_ENGINE_BINARY, 1.0.51) driven through Murage's own Fuigo driver against a fake
// Flux on loopback that records every request, in a network-disabled Linux container. The model asks for image_gen once
// per turn. Every home, store, model reply and credential is a fixture.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoVerdict, type AutoVerdict } from "../../auto-approve.ts";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../../contracts.ts";
import { routineTurnApproval } from "../../routine-permissions.ts";
import { recordEvents } from "../../testing/events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const output = process.env.FUIGO_IMAGE_TOOLS_OUT;
const REAL = process.platform === "linux" && !!binary;
useOutsideStoreFixture();

const PICTURE_TOOLS = ["image_gen", "image_edit", "image_to_video", "reference_to_video"];
const PICTURE_ASK = "Make me a picture of a red apple.";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
interface ToolDef { type?: string; function?: { name?: string }; name?: string }
const defName = (def: ToolDef) => def.function?.name ?? def.name ?? "";
type Seen = { turn: string; at: number; method: string; path: string; bytes: number; host?: string; tools?: string[]; pictureToolBytes?: number; toolsBytes?: number; toolResult?: string; otherTools?: string; restOfBody?: string; userTurns?: number };
const seen: Seen[] = [];
let current = "";
/** Off for the byte rows: the model answers without a tool call, so both arms carry the same history into session/load. */
let askForPicture = true;
/** The tool the model calls once per turn, offered or not (a forced call names a tool the engine was told to hide). */
let forced = "image_gen";
/** A real picture in the owner's workspace, for image_edit and the video tools to read. */
let fixtureImage = "";
let server: Server;
let port = 0;

function reply(res: ServerResponse, stream: boolean, message: { content: string | null; tool_calls?: unknown[] }, finish: string) {
  const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model" };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const delta: Record<string, unknown> = { role: "assistant", content: message.content ?? (message.tool_calls ? null : "") };
  if (message.tool_calls) delta.tool_calls = (message.tool_calls as Array<Record<string, unknown>>).map((c, index) => ({ index, ...c }));
  for (const [d, f] of [[delta, null], [{}, finish]] as const) res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
}

/** The fake Flux: every request is recorded; a chat call asks for image_gen once per turn, an image call returns 1 px. */
async function handle(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = (req.url ?? "").split("?")[0]!;
  const row: Seen = { turn: current, at: Date.now(), method: req.method ?? "", path, bytes: raw.length, host: req.headers.host };
  seen.push(row);
  if (req.method === "GET" && /\/models\/?$/.test(path)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", created: 0, owned_by: "fixture" }] }));
    return;
  }
  if (/\/images\/(generations|edits)\/?$/.test(path)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ created: 0, data: [{ b64_json: PNG }], usage: { total_tokens: 1 } }));
    return;
  }
  if (!/chat\/completions\/?$/.test(path)) { res.writeHead(404).end("{}"); return; }
  let body: { messages?: Array<{ role: string; content?: unknown }>; tools?: ToolDef[]; stream?: boolean } = {};
  try { body = JSON.parse(raw); } catch { /* recorded as is */ }
  const tools = body.tools ?? [];
  row.tools = tools.map(defName);
  row.toolsBytes = JSON.stringify(tools).length;
  row.pictureToolBytes = tools.filter((t) => PICTURE_TOOLS.includes(defName(t))).reduce((sum, t) => sum + JSON.stringify(t).length, 0);
  // every other byte of the request, as digests: the other tools, and the body without its tool list
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  row.otherTools = sha(tools.filter((t) => !PICTURE_TOOLS.includes(defName(t))));
  row.restOfBody = sha({ ...body, tools: undefined });
  const messages = body.messages ?? [];
  row.userTurns = messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(PICTURE_ASK)).length;
  const lastUser = messages.map((m) => m.role).lastIndexOf("user");
  const answered = messages.slice(lastUser + 1).some((m) => m.role === "assistant" || m.role === "tool");
  const result = messages.slice(lastUser + 1).find((m) => m.role === "tool");
  if (result) row.toolResult = JSON.stringify(result.content).slice(0, 600);
  if (answered || !askForPicture) { reply(res, body.stream === true, { content: "IMAGE_TOOLS_FIXTURE_DONE" }, "stop"); return; }
  // every required string argument of the forced tool's own definition (when it is offered) gets a fixture value
  const def = tools.find((t) => defName(t) === forced) as { function?: { parameters?: { required?: string[]; properties?: Record<string, { type?: string }> } } } | undefined;
  const args: Record<string, unknown> = { prompt: "a red apple on a table" };
  // reference_to_video takes `images` (up to 7) and/or `voices`, neither required
  if (forced === "reference_to_video") args.images = [fixtureImage];
  // a forced call to a hidden tool carries the same picture
  if (forced === "image_edit" && !def) args.image = fixtureImage;
  for (const name of def?.function?.parameters?.required ?? []) {
    const value = /image|url|path|reference/i.test(name) ? fixtureImage : /aspect/i.test(name) ? "16:9" : "a red apple on a table";
    args[name] ??= def?.function?.parameters?.properties?.[name]?.type === "array" ? [value] : value;
  }
  reply(res, body.stream === true, { content: null, tool_calls: [{ id: `call_${current.replace(/[^A-Za-z0-9]/g, "")}`, type: "function", function: { name: forced, arguments: JSON.stringify(args) } }] }, "tool_calls");
}

const LEVEL = {
  ask: { bot: { autoApprove: false, fullAccess: false, alwaysAllow: [] }, turn: { routeAsks: true, askLevel: true }, fullAuto: false },
  auto: { bot: { autoApprove: true, fullAccess: false, alwaysAllow: [] }, turn: { routeAsks: true }, fullAuto: false },
  full: { bot: { autoApprove: true, fullAccess: true, alwaysAllow: [] }, turn: { stopLine: true }, fullAuto: true },
  nolimits: { bot: { autoApprove: true, fullAccess: true, noLimits: true, alwaysAllow: [] }, turn: { stopLine: true }, fullAuto: true },
} as const;
type Level = keyof typeof LEVEL;
type Opened = Extract<RuntimeEvent, { type: "request.opened" }>;

function owner() {
  const home = join(mkdtempSync(join(tmpdir(), "fuigo-image-tools-")), "home");
  const work = join(home, "work");
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  mkdirSync(work);
  fixtureImage = join(work, "apple.png");
  writeFileSync(fixtureImage, Buffer.from(PNG, "base64"));
  writeFileSync(join(home, ".fuigo", "config.toml"), [
    '[model."flux-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
    'name = "Fake Flux"', 'env_key = "FUIGO_API_KEY"', 'api_backend = "chat_completions"', "",
  ].join("\n"));
  return { home, work };
}

async function engine(home: string, level: Level, environment: Record<string, string>): Promise<ProviderInstance> {
  return FuigoAgentDriver.create({ instanceId: `fuigo-image-tools-${level}-${Math.random().toString(36).slice(2, 6)}`, displayName: "Fuigo", enabled: true,
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"),
      // Desktop leaves the engine on its compiled Flux host (fuigo.ts transformEnv), so the fake Flux is reached as its proxy.
      HTTPS_PROXY: `http://127.0.0.1:${port}`, https_proxy: `http://127.0.0.1:${port}`, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", ...environment },
    config: { cli: binary, fullAuto: LEVEL[level].fullAuto } });
}

type Row = { level: Level; offered: boolean; offeredTools: string[]; pictureToolBytes: number; toolsBytes: number; bodyBytes: number; otherTools: string; restOfBody: string; userTurns: number; imageRequests: number; fluxConnects: string[]; toolResult: string | null; cards: Array<{ tool: string; card: boolean; source: string | null; rule: string | null; identity: unknown; heldFor?: number; leftWhileHeld?: number; resultWhileHeld?: boolean }>; completed: boolean; sessionId: string | null };

/** Murage's own decision for one engine request: what the server takes for every chat, room and routine turn (index.ts routineTurnApproval). */
type Door = (ev: Opened) => AutoVerdict;
/** A card is held this long, with every request the engine makes recorded, before the owner answers yes. */
const HOLD_MS = 4000;

async function turn(instance: ProviderInstance, level: Level, thread: string, cwd: string, resumeCursor?: string, opts: { door?: Door; extra?: Record<string, unknown> } = {}): Promise<Row> {
  current = `${level}:${thread}:${Math.random().toString(36).slice(2, 6)}`;
  const events = recordEvents(instance.adapter);
  const cards: Row["cards"] = [];
  let completed = false;
  try {
    const started = await instance.adapter.sendTurn({ threadId: thread, cwd, model: "flux-fixture", text: PICTURE_ASK, ...(resumeCursor ? { resumeCursor } : {}), ...LEVEL[level].turn, ...opts.extra } as never);
    const deadline = Date.now() + 120_000;
    let handled = 0;
    while (Date.now() < deadline && !completed) {
      for (; handled < events.events.length; handled++) {
        const e = events.events[handled]!;
        if (e.type === "request.opened") {
          const ev = e as Opened;
          if (ev.folderTrust) { await instance.adapter.respondToRequest(thread, ev.requestId!, { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] }); continue; }
          const v = opts.door ? opts.door(ev) : autoVerdict(LEVEL[level].bot as never, ev.tool, ev.summary ?? "", { fullAccessOrigin: "owner", stopLine: null, call: { toolCall: ev.toolCall, toolIdentity: ev.toolIdentity, toolKind: ev.toolKind, mcpMounts: ev.mcpMounts, engine: ev.toolEngine } } as never);
          const card: Row["cards"][number] = { tool: ev.tool, card: v.approve === null, source: v.source ?? null, rule: v.rule ?? null, identity: ev.toolIdentity ?? null };
          cards.push(card);
          if (opts.door && card.card) {
            // the card stays open: nothing is answered while the engine's every request is recorded
            const opened = Date.now();
            await new Promise((r) => setTimeout(r, HOLD_MS));
            const held = seen.filter((s) => s.turn === current && s.at >= opened);
            card.heldFor = Date.now() - opened;
            card.leftWhileHeld = held.filter((s) => s.method === "CONNECT" || /\/(images|videos?)\//.test(s.path)).length;
            card.resultWhileHeld = held.some((s) => s.toolResult !== undefined);
          }
          // the owner approves the card (a held one after the wait), so the row shows what runs once a card is answered yes
          await instance.adapter.respondToRequest(thread, ev.requestId!, { behavior: "allow" });
        }
        if (e.type === "turn.completed" && (e as { turnId?: string }).turnId === (started as { turnId?: string }).turnId) completed = true;
      }
      if (!completed) await new Promise((r) => setTimeout(r, 100));
    }
  } finally { events.stop(); }
  const mine = seen.filter((s) => s.turn === current);
  const chat = mine.find((s) => s.tools);
  return { level, offered: PICTURE_TOOLS.some((t) => chat?.tools?.includes(t)), offeredTools: PICTURE_TOOLS.filter((t) => chat?.tools?.includes(t)),
    pictureToolBytes: chat?.pictureToolBytes ?? 0, toolsBytes: chat?.toolsBytes ?? 0, bodyBytes: chat?.bytes ?? 0, otherTools: chat?.otherTools ?? "", restOfBody: chat?.restOfBody ?? "", userTurns: chat?.userTurns ?? 0,
    // an image call either reached the fake Flux, or the engine reports the Flux image URL it sent to (no network in the box)
    imageRequests: mine.filter((s) => /\/(images|videos?)\//.test(s.path) || /https?:\/\/[^\s)"]*\/(images|videos?)\//.test(s.toolResult ?? "")).length,
    fluxConnects: mine.filter((s) => s.method === "CONNECT").map((s) => s.path), toolResult: mine.find((s) => s.toolResult)?.toolResult ?? null, cards, completed,
    sessionId: (events.events.find((e) => e.type === "session.started") as { sessionId?: string } | undefined)?.sessionId ?? null };
}

const rows: Array<Row & { label: string }> = [];

describe.skipIf(!REAL)("H132: Fuigo's own picture tools on a desktop Fuigo bot (real Fuigo, fake Flux)", () => {
  const savedKey = process.env.FLUX_API_KEY;
  beforeAll(async () => {
    // The desktop shape: Murage holds a Flux key, so the driver hands it to the engine as FUIGO_API_KEY.
    process.env.FLUX_API_KEY = "sk-flux-fixture-only";
    ensureDirs();
    server = createServer((req, res) => { handle(req, res).catch(() => { try { res.writeHead(500).end(); } catch { /* closed */ } }); });
    // The engine's HTTPS proxy too: a call to the real Flux host is recorded by name (its body stays inside TLS) and refused.
    server.on("connect", (req, socket) => { seen.push({ turn: current, at: Date.now(), method: "CONNECT", path: req.url ?? "", bytes: 0 }); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    if (savedKey === undefined) delete process.env.FLUX_API_KEY; else process.env.FLUX_API_KEY = savedKey;
    if (output) writeFileSync(`${output}.json`, JSON.stringify({ rows, seen }, null, 1) + "\n");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  // A call the model makes anyway (a forced call) is answered with no request to Flux, and the tool is not offered.
  it.each((Object.keys(LEVEL) as Level[]).flatMap((level) => PICTURE_TOOLS.map((tool) => [level, tool] as const)))("%s: a forced %s call is refused, no picture or video is made, and the tool is not offered", async (level, tool) => {
    const { home, work } = owner();
    const instance = await engine(home, level, {});
    forced = tool;
    try {
      const row = await turn(instance, level, `h132-${level}-${tool}`, work);
      rows.push({ ...row, label: `${level}-forced-${tool}` });
      expect(row.completed).toBe(true);
      expect({ answered: row.toolResult !== null, imageRequests: row.imageRequests }).toEqual({ answered: true, imageRequests: 0 });
      expect(row.offeredTools).toEqual([]);
    } finally { forced = "image_gen"; await instance.dispose(); }
  }, 300_000);

  // (C) the permission door: an owner who switched image_gen back on gets a card for every call below No limits.
  it.each(Object.keys(LEVEL) as Level[])("%s: an owner's own FUIGO_IMAGE_GEN=1 is kept; its call asks the owner below No limits", async (level) => {
    const { home, work } = owner();
    const instance = await engine(home, level, { FUIGO_IMAGE_GEN: "1" });
    try {
      const row = await turn(instance, level, `h132-owner-${level}`, work);
      rows.push({ ...row, label: `owner-image-gen-1-${level}` });
      expect(row.cards.map((c) => ({ card: c.card, rule: c.rule }))).toEqual([level === "nolimits" ? { card: false, rule: null } : { card: true, rule: "engine-picture image_gen" }]);
      expect(row.offeredTools).toEqual(["image_gen"]);
    } finally { await instance.dispose(); }
  }, 300_000);

  // (C) ALONE (MAIN-RULING :25112): the owner switched all three back on, so Murage's permission door is the only lock left.
  // Each request is decided by the server's own decision for that kind of turn (index.ts routineTurnApproval): an owner's
  // chat, a room speaker, a routine run. A card is held HOLD_MS with nothing answered, then the owner says yes.
  const OWNER_ALL_ON = { FUIGO_IMAGE_GEN: "1", FUIGO_IMAGE_EDIT: "1", FUIGO_VIDEO_GEN: "1" };
  const MODE = { ask: "ask", auto: "auto", full: "full", nolimits: "unlimited" } as const;
  const callOf = (ev: Opened) => ({ toolCall: ev.toolCall, toolIdentity: ev.toolIdentity, toolKind: ev.toolKind, mcpMounts: ev.mcpMounts, engine: ev.toolEngine });
  const DOORS = {
    chat: (level: Level): Door => (ev) => routineTurnApproval({ bot: LEVEL[level].bot as never, speaker: LEVEL[level].bot as never, tool: ev.tool, summary: ev.summary ?? "",
      context: { fullAccessOrigin: "owner", noLimitsOrigin: "owner", ownerStarted: true, stopLine: null, call: callOf(ev) } as never }).verdict,
    room: (level: Level): Door => (ev) => routineTurnApproval({ speaker: LEVEL[level].bot as never, tool: ev.tool, summary: ev.summary ?? "",
      context: { fullAccessOrigin: "owner", noLimitsOrigin: "owner", stopLine: null, call: callOf(ev) } as never }).verdict,
    routine: (level: Level): Door => (ev) => routineTurnApproval({ bot: LEVEL[level].bot as never, run: { permissionExplicit: true, permissionMode: MODE[level], alwaysAllow: [] }, tool: ev.tool, summary: ev.summary ?? "",
      context: { fullAccessOrigin: "owner", ownerStarted: true, stopLine: null, call: callOf(ev) } as never }).verdict,
  };
  const EXTRA = { chat: {}, room: {}, routine: { background: true } };
  type Kind = keyof typeof DOORS;
  const doorRows: Array<[Kind, Level, string]> = [
    ...(Object.keys(LEVEL) as Level[]).flatMap((level) => PICTURE_TOOLS.map((tool) => ["chat", level, tool] as [Kind, Level, string])),
    ...(["room", "routine"] as const).flatMap((kind) => (["auto", "full"] as const).flatMap((level) => PICTURE_TOOLS.map((tool) => [kind, level, tool] as [Kind, Level, string]))),
  ];
  it.each(doorRows)("door alone, %s turn at %s: an owner-enabled %s call gets a card below No limits and nothing leaves before it is answered", async (kind, level, tool) => {
    const { home, work } = owner();
    const instance = await engine(home, level, OWNER_ALL_ON);
    forced = tool;
    try {
      const row = await turn(instance, level, `h132-door-${kind}-${level}-${tool}`, work, undefined, { door: DOORS[kind](level), extra: EXTRA[kind] });
      rows.push({ ...row, label: `door-${kind}-${level}-${tool}` });
      expect(row.completed).toBe(true);
      expect(row.offeredTools).toContain(tool);
      const shown = row.cards.map((c) => ({ card: c.card, rule: c.card ? c.rule : null, leftWhileHeld: c.leftWhileHeld ?? null, resultWhileHeld: c.resultWhileHeld ?? null }));
      // No limits: no card, the call runs (owner No limits turns are not judged by the door)
      expect(shown).toEqual([level === "nolimits" ? { card: false, rule: null, leftWhileHeld: null, resultWhileHeld: null } : { card: true, rule: `engine-picture ${tool}`, leftWhileHeld: 0, resultWhileHeld: false }]);
      // the hold proves something: once answered yes, the call does go to Flux
      expect(row.imageRequests).toBe(1);
    } finally { forced = "image_gen"; await instance.dispose(); }
  }, 300_000);

  // MAIN-RULING :25111 (3): in a room speaker's turn and a routine run the four tools are gone too, and a forced call is refused.
  it.each((["room", "routine"] as const).flatMap((kind) => PICTURE_TOOLS.map((tool) => [kind, tool] as const)))("%s turn at Full: a forced %s call is refused and the tool is not offered", async (kind, tool) => {
    const { home, work } = owner();
    const instance = await engine(home, "full", {});
    forced = tool;
    try {
      const row = await turn(instance, "full", `h132-${kind}-${tool}`, work, undefined, { door: DOORS[kind]("full"), extra: EXTRA[kind] });
      rows.push({ ...row, label: `${kind}-forced-${tool}` });
      expect(row.completed).toBe(true);
      expect({ answered: row.toolResult !== null, imageRequests: row.imageRequests, offered: row.offeredTools }).toEqual({ answered: true, imageRequests: 0, offered: [] });
    } finally { forced = "image_gen"; await instance.dispose(); }
  }, 300_000);

  it("the address Fuigo's two video tools call, with an owner's own FUIGO_VIDEO_GEN=1 (recorded for MAIN)", async () => {
    const { home, work } = owner();
    const instance = await engine(home, "full", { FUIGO_VIDEO_GEN: "1" });
    try {
      for (const tool of ["image_to_video", "reference_to_video"]) {
        forced = tool;
        const row = await turn(instance, "full", `h132-video-${tool}`, work);
        rows.push({ ...row, label: `owner-video-gen-1-${tool}` });
        expect(row.offeredTools).toEqual(["image_to_video", "reference_to_video"]);
        expect(row.imageRequests).toBe(1);
      }
    } finally { forced = "image_gen"; await instance.dispose(); }
  }, 300_000);

  it("the request is 7251 bytes smaller and every other byte is the same, also after session/load", async () => {
    // one owner home for both arms: the workspace path is in the prompt, so only the switches differ
    const { home, work } = owner();
    askForPicture = false;
    const run = async (environment: Record<string, string>, label: string) => {
      const first = await engine(home, "full", environment);
      let one: Row;
      try { one = await turn(first, "full", "h132-bytes", work); } finally { await first.dispose(); }
      // a new engine process resumes the first session (session/load), so the first ask is in its history
      expect(one.sessionId).toBeTruthy();
      const second = await engine(home, "full", environment);
      let two: Row;
      try { two = await turn(second, "full", "h132-bytes", work, one.sessionId!); } finally { await second.dispose(); }
      rows.push({ ...one, label: `${label}-new` }, { ...two, label: `${label}-load` });
      return [one, two] as const;
    };
    const [on, onLoad] = await run({ FUIGO_IMAGE_GEN: "1", FUIGO_IMAGE_EDIT: "1", FUIGO_VIDEO_GEN: "1" }, "owner-all-on");
    const [off, offLoad] = await run({}, "default");
    askForPicture = true;
    expect([onLoad.userTurns, offLoad.userTurns]).toEqual([2, 2]);
    for (const [with4, without] of [[on, off], [onLoad, offLoad]] as const) {
      expect(with4.offeredTools).toEqual(PICTURE_TOOLS);
      // the four definitions are 7251 bytes; the request also loses the four commas between them
      expect({ offered: without.offeredTools, removed: with4.pictureToolBytes, saved: with4.bodyBytes - without.bodyBytes }).toEqual({ offered: [], removed: 7251, saved: 7255 });
      expect([without.otherTools, without.restOfBody]).toEqual([with4.otherTools, with4.restOfBody]);
    }
  }, 600_000);
});
