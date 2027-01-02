// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-h122-transcript (MAIN-RULING :27965, H133 precheck3). Owners: lane q1026-h122-transcript owns these witnesses and the server
// side (store.ts senderSubject/withTurnSender, transcript-page.ts senderWithheld, index.ts transcriptSender/transcriptViewer, the live
// frame filter in wants); companion/src/routes.ts pairedProfileHeaders is the door side, same owner; rulings = MAIN.
//
// A Help question sent from an UNSIGNED door context (no paired-profile proof) is committed to the transcript. A signed paired device
// (the profile proof: the owner's subject) then reads the same conversation: history, the /api/bots page a reload opens on, and the
// live stream. The unsigned turn and its reply must not reach the signed reader on any of those paths; the unsigned context still
// reads its own turn, the desktop owner reads everything, and the signed reader's own turn still shows. Real server
// (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages with noSteer, the Help send), real Claude driver over the
// fake CLI.
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { cookieName, createBrowserHandler, type BrowserDeviceStore } from "../companion/src/browser.ts";
import { createProxyHandler } from "../companion/src/proxy.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "sender-ws-"));
const ANSWER = "Here is how that setting works.";
const UNSIGNED_Q = "Unsigned context question about the settings page";
const SIGNED_Q = "Signed context question about the inbox";
const ROOM_SIGNED_Q = "Signed context question in the room";
const ROOM_UNSIGNED_Q = "Unsigned context question in the room";
const DESKTOP_Q = "Desktop owner question about the calendar";
// An earlier version's files (before 1.0.26 no row records a sender context): the server imports them on first read (message-db.ts
// importLegacy), the path an installed phone owner's history takes through the upgrade.
const LEGACY_THREAD = "legacy-thread-fixture";
const LEGACY = { question: "legacy-question-row", reply: "legacy-reply-row" };
// A setup conversation with two open confirm cards (the intake route's precondition; the route itself writes the answers) and the thread
// the call notes are written to.
const INTAKE_BOT = "intake-bot", INTAKE_THREAD = "intake-thread-fixture";
const confirmCard = (id: string, at: number, parentId: string | null) => ({ id, at, parentId, role: "bot", kind: "options",
  card: { options: [], intake: { step: "confirm", asked: 1, outcome: "general" } } });
// A busy room: the desktop's turn whose prompt carries HOLD is held by the fake CLI until GATE exists (fake-claude-cli.ts HOLD_MARKER).
const HOLD = "HOLD-BUSY-ROOM-TURN", GATE = join(WS, "room-gate"), HELD = join(WS, "room-held");
const QUEUED = { signed: "Signed context send queued in a busy room", unsigned: "Unsigned context send queued in a busy room" };
const FALLBACK = { signed: "Signed context send on the fallback room queue", unsigned: "Unsigned context send on the fallback room queue" };
const INTAKE = { signed: "Desktop owner intake answer", unsigned: "A door's intake answer (refused)" };
const CALL = { signed: "Signed context words said on a call", unsigned: "Unsigned context words said on a call" };
// r9: rows the image route and the card route answer about, stored by an earlier version of this build with their sender context (an
// unsigned ("") turn with its card and screen, then a turn from a context no door here holds, then the unsigned context's card under it).
// The routes under test are real; only which context wrote each row is fixed here (no fixture CLI writes cards or screens).
const ROWS_BOT = "rows-bot", ROWS_THREAD = "rows-thread-fixture", ELSEWHERE = "seeded-other-context";
const PNG = Buffer.from("fixture screen capture").toString("base64");
const R = { qU: "rows-q-unsigned", cardU: "rows-card-unsigned", screenU: "rows-screen-unsigned", qO: "rows-q-elsewhere", cardO: "rows-card-elsewhere",
  screenO: "rows-screen-elsewhere", cardU2: "rows-card-unsigned-late" };
const rowsThread = [
  { id: R.qU, at: 1, parentId: null, role: "user", kind: "text", text: "Unsigned question with a card", senderSubject: "" },
  { id: R.cardU, at: 2, parentId: R.qU, role: "bot", kind: "options", card: { options: [] }, senderSubject: "" },
  { id: R.screenU, at: 3, parentId: R.cardU, role: "bot", kind: "screen", png: PNG, mime: "image/png", senderSubject: "" },
  { id: R.qO, at: 4, parentId: R.screenU, role: "user", kind: "text", text: "Question from another context", senderSubject: ELSEWHERE },
  { id: R.cardO, at: 5, parentId: R.qO, role: "bot", kind: "options", card: { options: [] }, senderSubject: ELSEWHERE },
  { id: R.screenO, at: 6, parentId: R.cardO, role: "bot", kind: "screen", png: PNG, mime: "image/png", senderSubject: ELSEWHERE },
  { id: R.cardU2, at: 7, parentId: R.screenO, role: "bot", kind: "options", card: { options: [] }, senderSubject: "" },
];
const legacyFiles = {
  "bots.json": JSON.stringify([{ id: "legacy-bot", threadId: LEGACY_THREAD, name: "Legacy help", title: "", description: "", notifications: true,
    color: "blue", unread: false, modelSelection: { instanceId: "help", model: "claude-sonnet-5" }, resumeCursors: {}, createdAt: 1 },
  { id: INTAKE_BOT, threadId: INTAKE_THREAD, name: "Setup fixture", title: "", description: "", notifications: true,
    color: "blue", unread: false, modelSelection: { instanceId: "help", model: "claude-sonnet-5" }, resumeCursors: {}, createdAt: 2 },
  { id: ROWS_BOT, threadId: ROWS_THREAD, name: "Rows fixture", title: "", description: "", notifications: true,
    color: "blue", unread: false, modelSelection: { instanceId: "help", model: "claude-sonnet-5" }, resumeCursors: {}, createdAt: 3 }]),
  [`messages-${ROWS_THREAD}.json`]: JSON.stringify({ activeLeafId: R.cardU2, messages: rowsThread }),
  [`messages-${INTAKE_THREAD}.json`]: JSON.stringify({ activeLeafId: "intake-card-u", messages: [confirmCard("intake-card-u", 1, null)] }),
  [`messages-${LEGACY_THREAD}.json`]: JSON.stringify({ activeLeafId: LEGACY.reply, messages: [
    { id: LEGACY.question, at: 1, parentId: null, role: "user", kind: "text", text: "A question asked before the update" },
    { id: LEGACY.reply, at: 2, parentId: LEGACY.question, role: "bot", kind: "text", text: "An answer given before the update" },
  ] }),
};
const turns = Array.from({ length: 30 }, () => [["text", ANSWER]]);

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
// The real companion doors in front of the real server (MAIN-RULING :27985): the owner's phone, already paired before the update (the
// registry knows its token; nothing is redeemed again), a demo device on the same door (no profile proof), and the owner's browser
// session (paired, by its cookie).
let phoneDoor: Server, browserDoor: Server, phoneUrl = "", browserUrl = "";
const PHONE = "Bearer phone-paired-before-update", DEMO = "Bearer demo-device";
// M4 (MAIN-RULING :28421): the share-and-ask bearers the registry resolves (devices.ts authenticatePhoneAsk): the owner's paired phone and
// a demo pairing (named demo by the registry, companion/test/phone-ask-mint.test.ts witnesses that half).
const ASK_TOKEN = { owner: `murage_pa_${"o".repeat(43)}`, demo: `murage_pa_${"m".repeat(43)}` };
const browserStore = (): BrowserDeviceStore => ({
  redeem: () => ({ error: "unused" }), openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null,
  issuePushTokens: () => null, pushBinding: () => null, authenticatePush: () => null, approvalIdentity: () => null,
  resolveSession: (value) => value === "owner-browser-session" ? {
    device: { id: "owner-browser", name: "Fixture browser", cloudDesktopAccess: false }, session: { expiresAt: Date.now() + 600_000 }, sessionId: "owner-browser-rec",
  } : null,
  sessionDeadline: (id) => (id === "owner-browser-rec" ? Date.now() + 600_000 : null),
  authenticatePhoneAsk: (t) => t === ASK_TOKEN.owner ? { deviceId: "owner-phone-ask", generation: 1 } : t === ASK_TOKEN.demo ? { deviceId: "demo-phone-ask", generation: 1, demo: true } : null,
});
const listen = async (server: Server) => { await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(server.address() as AddressInfo).port}`; };
const shut = async (server: Server | undefined) => { if (!server) return; server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); };
const doorRows = async (door: "phone" | "demo" | "browser", threadId: string): Promise<string[]> => {
  const url = door === "browser" ? browserUrl : phoneUrl;
  const headers: Record<string, string> = door === "browser"
    ? { cookie: `${cookieName("http")}=owner-browser-session`, origin: browserUrl } : { authorization: door === "phone" ? PHONE : DEMO };
  const res = await fetch(`${url}/api/threads/${threadId}/messages?limit=200`, { headers });
  const body = await res.json().catch(() => null) as any;
  expect(res.status, `${door} ${JSON.stringify(body)}`).toBe(200);
  return ((body?.messages ?? []) as any[]).map(m => m.id as string);
};
const token = () => String(process.env.MURAGE_TEST_DOOR_TOKEN);
// a door request without the profile proof (the unsigned context) and a paired device with it (the signed context)
const unsigned = () => ({ "x-murage-companion": "1", "x-murage-door-token": token(), "x-murage-companion-token": token() });
const signed = () => ({ ...unsigned(), "x-murage-paired-profile": token() });
const api = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const history = async (headers: Record<string, string>, threadId: string, query = "limit=200"): Promise<any[]> =>
  ((await api(headers, "GET", `/api/threads/${threadId}/messages?${query}`)).body?.messages ?? []) as any[];
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
type Pair = { question: string; reply: string };
/** Wait, on the desktop's read, for the committed question `text` and the row that answers it (the scripted reply, or any row written
 * under it when `anyReply`: an intake card's closing line, a call note's status line). The reply may hang under Murage's own lines of
 * the turn (murageLine, e.g. the warm.s2r "Waking up" line of a cold engine, claude.ts wake-<turnId>), never under another row. */
async function committed(threadId: string, text: string, anyReply = false): Promise<Pair> {
  const pair = await poll(async () => {
    const rows = await history(desktop, threadId);
    const question = rows.find(m => m.role === "user" && m.text === text);
    const byId = new Map(rows.map(m => [m.id as string, m]));
    const under = (m: any): boolean => { const parent = byId.get(m.parentId); return m.parentId === question.id || (parent?.murageLine === true && under(parent)); };
    const reply = question && rows.find(m => m.role !== "user" && under(m) && (anyReply || (m.kind === "text" && m.text === ANSWER)));
    return question && reply ? { question: question.id as string, reply: reply.id as string } : null;
  }, 90_000);
  expect(pair, `committed ${text}`).not.toBeNull();
  await new Promise(r => setTimeout(r, 1500)); // let the turn's trailing patches land on every stream
  return pair!;
}
/** Send as `headers` (the Help send: noSteer; or a room's own send route) and wait for the committed question and its reply. */
async function ask(headers: Record<string, string>, bot: { id: string; threadId: string }, text: string, room?: string) {
  const sent = room
    ? await api(headers, "POST", `/api/groups/${room}/messages`, { text })
    : await api(headers, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer: true });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  return committed(bot.threadId, text);
}
/** A send to a room that is working: accepted onto its queue (no line yet). */
async function queue(headers: Record<string, string>, room: string, text: string) {
  const sent = await api(headers, "POST", `/api/groups/${room}/messages`, { text });
  expect({ status: sent.status, queued: sent.body?.queued }, JSON.stringify(sent.body)).toEqual({ status: 202, queued: true });
}

async function boot(script: string[][][], state?: string, echoLog?: string, extra = "") {
  chmodSync(FAKE_CLAUDE, 0o755);
  const instances = { help: { driver: "claudeAgent", displayName: "Claude fixture help", config: { cli: FAKE_CLAUDE },
    environment: { ...(echoLog ? { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP_LOG: echoLog } : { FAKE_CLAUDE_SCRIPT: JSON.stringify(script) }), ...(state ? { FAKE_CLAUDE_SCRIPT_STATE: state } : {}), FAKE_CLAUDE_HOLD_MARKER: HOLD, FAKE_CLAUDE_HOLD_GATE: GATE, FAKE_CLAUDE_HOLD_SEEN: HELD } } };
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, seedFiles: legacyFiles, instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    Object.assign(cfg.instances, ${JSON.stringify(instances)}); ${extra}
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const harnessPort = Number(new URL(fixture.info.url).port);
  phoneUrl = await listen(phoneDoor = createServer(createProxyHandler({
    harnessPort, companionToken: token(), redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
    authenticate: (t) => t === PHONE.slice(7) ? { id: "owner-phone", cloudDesktopAccess: false } : t === DEMO.slice(7) ? { id: "demo-phone", cloudDesktopAccess: false, demo: true } : null,
  })));
  browserUrl = await listen(browserDoor = createServer(createBrowserHandler({
    harnessPort, companionToken: token(), devices: browserStore(), identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }),
  })));
  const created = await api(desktop, "POST", "/api/bots", { name: "Fixture help", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api(desktop, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot as { id: string; threadId: string };
}
async function closeDoors() {
  await shut(phoneDoor);
  await shut(browserDoor);
  await fixture?.close();
}
afterAll(() => rmSync(WS, { recursive: true, force: true }));

// Each turn gets distinct words across CLI restarts. The final bot frame fences both reads, even for
// a door denied the last reply. Only the original stream's cursor can satisfy the resume check.
describe("TS-RUNTIME sender on live and resumed reply text", () => {
  const cases = [
    { mode: "direct", sender: "unsigned", reply: "Copper meadow." },
    { mode: "direct", sender: "signed", reply: "Silver orchard." },
    { mode: "direct", sender: "desktop", reply: "Golden hillside." },
    { mode: "chat", sender: "unsigned", reply: "Indigo valley." },
    { mode: "chat", sender: "signed", reply: "Amber sunrise." },
    { mode: "goal", sender: "unsigned", reply: "Violet moonlight." },
    { mode: "goal", sender: "signed", reply: "Scarlet sunset." },
  ] as const;
  const readers = ["desktop", "phone", "browser", "demo"] as const;
  type Reader = typeof readers[number];
  const connect = (reader: Reader, cursor?: string) => {
    const url = reader === "desktop" ? fixture.info.url : reader === "browser" ? browserUrl : phoneUrl;
    const headers: Record<string, string> = reader === "desktop" ? desktop : reader === "browser"
      ? { cookie: `${cookieName("http")}=owner-browser-session`, origin: browserUrl }
      : { authorization: reader === "phone" ? PHONE : DEMO };
    return openSse(`${url}/api/events?cards=beside`, { ...headers, ...(cursor ? { "last-event-id": cursor } : {}) });
  };
  const frames = new Map<string, SseRecorder["frames"]>();
  const open = new Set<SseRecorder>();
  beforeAll(async () => {
    const script = cases.map(({ reply }) => [["delta", reply], ["text", reply]]);
    const bot = await boot(script, join(WS, "runtime-turn"));
    const made = await api(desktop, "POST", "/api/groups", { name: "Runtime room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBeLessThan(300);
    const room = made.body.group;
    for (const { sender, mode, reply } of cases) {
      const streams = new Map<Reader, SseRecorder>();
      for (const reader of readers) {
        const live = await connect(reader);
        open.add(live);
        streams.set(reader, live);
      }
      const headers = sender === "desktop" ? desktop : sender === "signed" ? signed() : unsigned();
      const text = `Question from ${sender} in ${mode}`;
      const sent = mode === "direct"
        ? await api(headers, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer: true })
        : await api(headers, "POST", `/api/groups/${room.id}/messages`, { text, mode });
      expect(sent.status, text).toBeLessThan(300);
      // Wait on the stored reply, independent of delivery through runtime SSE.
      const thread = mode === "direct" ? bot.threadId : room.threadId;
      expect(await poll(async () => (await history(desktop, thread)).some(m => m.text === reply), 60_000), text).toBe(true);
      // The owner stream can hold the last word until the turn closes.
      await streams.get("desktop")!.until(f => f.kind === "runtime" && f.event.threadId === thread && f.event.type === "turn.completed");
      const end = await api(desktop, "POST", "/api/bots", { name: `End of ${text}` });
      expect(end.status).toBe(201);
      const barrier = (f: any) => f.kind === "bot" && f.bot?.id === end.body.bot.id;
      for (const [reader, live] of streams) {
        await live.until(barrier);
        frames.set(`${reply}:live:${reader}`, live.frames);
        const hello = await live.until(f => f.kind === "hello");
        live.close();
        const resumed = await connect(reader, hello.cursor);
        open.add(resumed);
        expect((await resumed.until(f => f.kind === "hello")).resumed, reader).toBe(true);
        await resumed.until(barrier);
        frames.set(`${reply}:resumed:${reader}`, resumed.frames);
        resumed.close();
      }
    }
  }, 240_000);
  afterAll(async () => {
    for (const stream of open) stream.close();
    await closeDoors();
  });

  for (const phase of ["live", "resumed"] as const) {
    for (const { mode, sender, reply } of cases) {
      for (const kind of mode === "goal" ? ["item.completed"] : ["content.delta", "item.completed"]) {
        it(`${phase} ${mode} ${sender} ${kind}`, () => {
          // q1026-ownerverb F1 R5 (re-pinned): the sender rule is which readers get the reply's frames at all (unchanged); the reply's
          // words ride a live frame only to the owner's own surfaces (desktop, paired phone); the browser door, a demo pairing (never the
          // owner, companion/src/routes.ts ownerProofToken) and every resumed stream get the same frames wordless and take the words from
          // the reply row
          const seen = Object.fromEntries(readers.map(reader => {
            const texts = frames.get(`${reply}:${phase}:${reader}`)!.flatMap(f => {
              if (f.kind !== "runtime" || f.event.type !== kind) return [];
              const event = f.event;
              if (kind === "content.delta") return event.streamKind === "assistant_text" ? [event.delta] : [];
              return event.itemType === "assistant_text" ? [event.text] : [];
            });
            return [reader, { framed: texts.length > 0, words: texts.join("") }];
          }));
          const gets = { desktop: true, phone: sender !== "unsigned", browser: sender !== "unsigned", demo: sender === "unsigned" };
          const worded = (reader: Reader) => phase === "live" && reader !== "browser" && reader !== "demo" && gets[reader] ? reply : "";
          expect(seen).toEqual(Object.fromEntries(readers.map(reader => [reader, { framed: gets[reader], words: worded(reader) }])));
        });
      }
    }
  }
});


describe("TS-REFUSAL sender on live and resumed terminal controls", () => {
  afterAll(closeDoors);
  it("only the sending context and the desktop see the refused turn end", async () => {
    const arm = join(WS, "refuse-turn");
    const bot = await boot([[["text", ANSWER]]], undefined, undefined, `
      const { checkedOpenTurns, currentTurnLineage, refuseRetainedTurn } =
        await import(${JSON.stringify(new URL("./memory/lineage-write.ts", import.meta.url).href)});
      const arm = ${JSON.stringify(arm)};
      setInterval(() => {
        if (!fs.existsSync(arm)) return;
        const turn = currentTurnLineage(fs.readFileSync(arm, "utf8"));
        if (!turn) return;
        fs.unlinkSync(arm);
        for (const member of checkedOpenTurns(turn)) refuseRetainedTurn(member, { state: "withheld", reason: "deny-session" });
      }, 25).unref();
    `);
    const streams: SseRecorder[] = [];
    const connect = async (headers: Record<string, string>, cursor?: string) => {
      const stream = await openSse(`${fixture.info.url}/api/events?cards=beside`, { ...headers, ...(cursor ? { "last-event-id": cursor } : {}) });
      streams.push(stream);
      return stream;
    };
    try {
      const owner = await connect(desktop), own = await connect(unsigned()), foreign = await connect(signed());
      const ownHello = await own.until(frame => frame.kind === "hello"), foreignHello = await foreign.until(frame => frame.kind === "hello");
      const sent = await api(unsigned(), "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: HOLD, noSteer: true });
      expect(sent.status).toBe(202);
      await owner.until(frame => frame.kind === "runtime" && frame.event.type === "turn.started" && frame.event.threadId === bot.threadId);
      expect(await poll(() => existsSync(HELD), 40_000)).toBe(true);
      writeFileSync(arm + ".next", bot.threadId);
      renameSync(arm + ".next", arm);
      expect(await poll(() => !existsSync(arm), 10_000)).toBe(true);
      const terminal = (frame: any) => frame.kind === "runtime" && frame.event.threadId === bot.threadId &&
        frame.event.type === "turn.completed" && frame.event.stopReason === "memory_refused";
      const fence = await api(desktop, "POST", "/api/bots", { name: "After the refusal" });
      expect(fence.status).toBe(201);
      const seen = async (stream: SseRecorder) => {
        await stream.until(frame => frame.kind === "bot" && frame.bot?.id === fence.body.bot.id);
        return stream.frames.filter(terminal).map(frame => frame.event.eventId);
      };
      const ownReplay = await connect(unsigned(), ownHello.cursor), foreignReplay = await connect(signed(), foreignHello.cursor);
      expect((await ownReplay.until(frame => frame.kind === "hello")).resumed).toBe(true);
      expect((await foreignReplay.until(frame => frame.kind === "hello")).resumed).toBe(true);
      const ownerLive = await seen(owner);
      expect(ownerLive).toHaveLength(1);
      expect(await seen(own)).toEqual(ownerLive);
      expect(await seen(ownReplay)).toEqual(ownerLive);
      expect({ live: await seen(foreign), replay: await seen(foreignReplay) }).toEqual({ live: [], replay: [] });
    } finally {
      streams.forEach(stream => stream.close());
      rmSync(HELD, { force: true });
    }
  }, 120_000);
});

describe("TS-STOP with mixed senders", () => {
  it("paired Stop everywhere reaches a running turn from another sender", async () => {
    const bot = await boot(turns, join(WS, "everywhere"));
    const path = `/api/bots/${bot.id}`;
    const busy = async () => (await api(desktop, "GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).busy;
    try {
      expect((await api(unsigned(), "POST", path + "/messages", { text: HOLD })).status).toBe(202);
      expect(await poll(() => existsSync(HELD), 40_000)).toBe(true);
      expect(await busy()).toBe(true);
      const stop = await api(signed(), "POST", path + "/interrupt", { all: true });
      expect({ stop, running: Boolean(await busy()) }).toEqual({
        stop: { status: 200, body: { ok: true, stopped: 1, unconfirmed: 0 } }, running: false,
      });
    } finally {
      writeFileSync(GATE, "go");
      await closeDoors();
      rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    }
  }, 120_000);

  it.each(["direct", "room", "bot in room"])("%s holds only the paired owner's waiting work", async mode => {
    const bot = await boot(turns, join(WS, mode));
    const room = mode.endsWith("room");
    const target = room ? (await api(desktop, "POST", "/api/groups", { name: "Shared", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group : bot;
    const { threadId } = target;
    const path = room ? `/api/groups/${target.id}` : `/api/bots/${bot.id}`;
    const send = (headers: Record<string, string>, text: string) => api(headers, "POST", path + "/messages", { threadId, text, ...(!room && { noSteer: true }) });
    const mine = "Keep this message", other = "Continue this message";
    const pending = async () => ((await api(signed(), "GET", "/api/bots")).body.pendingSends?.[threadId] ?? []).map((row: any) => [row.text, row.state]);
    try {
      expect((await send(unsigned(), HOLD)).status).toBe(202);
      expect(await poll(() => existsSync(HELD), 40_000)).toBe(true);
      if (mode === "bot in room") expect((await api(desktop, "PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
      const queued = await send(signed(), mine);
      expect(queued.body.queued).toBe(true);
      expect((await send(unsigned(), other)).body.queued).toBe(true);
      expect(await pending()).toEqual([[mine, "queued"]]);
      const route = mode === "room" ? path : `/api/bots/${bot.id}`;
      const stop = await api(signed(), "POST", route + "/interrupt", { threadId, ...(!room && { queueIds: [] }) });
      const held = await pending();
      writeFileSync(GATE, "go");
      const continued = await poll(async () => {
        const rows = await history(unsigned(), threadId);
        return rows.some(m => m.text === other) && rows.filter(m => m.text === ANSWER).length >= 2;
      }, 20_000);
      const rows = await history(desktop, threadId);
      const sent = rows.some(m => m.text === mine);
      const replies = rows.filter(m => m.text === ANSWER).length;
      expect({ stop, held, continued, sent, replies, after: await pending() }).toEqual({
        replies: 2,
        stop: { status: 200, body: { ok: true, unconfirmed: true } },
        held: [[mine, "refused"]], continued: true, sent: false, after: [[mine, "refused"]],
      });
    } finally {
      await closeDoors();
      rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    }
  }, 120_000);
});

describe("TS-MIXED plain queued turns", () => {
  afterAll(closeDoors);
  it("runs adjacent signed and unsigned sends as separate prompts and streams each reply only to its own reader", async () => {
    const replies = ["Initial reply.", "First reply.", "Second reply."];
    const bot = await boot(replies.map(reply => [["text", reply]]), join(WS, "mixed-turn"));
    const url = `${fixture.info.url}/api/events`;
    const owner = await openSse(url, desktop);
    const paired = await openSse(url, signed());
    const demo = await openSse(url, unsigned());
    const send = async (headers: Record<string, string>, text: string, isolated = false) => {
      const result = await api(headers, "POST", `/api/bots/${bot.id}/messages`, { text, ...(isolated ? { noSteer: true } : {}) });
      expect(result.status, text).toBeLessThan(300);
      return result.body;
    };
    try {
      await send(desktop, HOLD, true);
      expect(await poll(() => existsSync(HELD), 40_000)).toBe(true);
      for (const [headers, text] of [[signed(), "First queued question"], [unsigned(), "Second queued question"]] as const) {
        expect((await send(headers, text)).queued, text).toBe(true);
      }
      writeFileSync(GATE, "go");
      await expect.poll(async () => {
        const state = (await api(desktop, "GET", "/api/bots?messages=0")).body;
        return !state.bots.find((b: any) => b.id === bot.id).busy && !state.pendingSends?.[bot.threadId]?.length &&
          (await history(desktop, bot.threadId)).some(m => m.text === replies[1]);
      }, { timeout: 60_000 }).toBe(true);
      const end = await api(desktop, "POST", "/api/bots", { name: "After both queued turns" });
      const read = async (stream: SseRecorder) => {
        await stream.until(f => f.kind === "bot" && f.bot?.id === end.body.bot.id);
        return stream.frames.filter(f => f.kind === "runtime" && f.event.threadId === bot.threadId &&
          f.event.type === "item.completed" && f.event.itemType === "assistant_text").map(f => f.event.text);
      };
      expect({ desktop: await read(owner), signed: await read(paired), unsigned: await read(demo) })
        .toEqual({ desktop: replies, signed: replies.slice(0, 2), unsigned: replies.slice(2) });
    } finally {
      owner.close(); paired.close(); demo.close();
      rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    }
  }, 120_000);
});

describe("q1026-h122-transcript: a turn is shown only to the context that sent it (desktop owner sees every turn)", () => {
  let bot: { id: string; threadId: string };
  let room: { id: string; threadId: string };
  let signedStream: SseRecorder, unsignedStream: SseRecorder;
  let u: { question: string; reply: string }, s: { question: string; reply: string };
  let d: { question: string; reply: string };
  let ru: { question: string; reply: string }, rs: { question: string; reply: string };
  let queued: { signed: Pair; unsigned: Pair }, fallback: { signed: Pair; unsigned: Pair };
  const waiting = { signed: [] as string[], unsigned: [] as string[] };
  let intake: Pair;
  const call = {} as { signed: Pair; unsigned: Pair };
  beforeAll(async () => {
    bot = await boot(turns);
    signedStream = await openSse(`${fixture.info.url}/api/events`, signed());
    unsignedStream = await openSse(`${fixture.info.url}/api/events`, unsigned());
    u = await ask(unsigned(), bot, UNSIGNED_Q);
    s = await ask(signed(), bot, SIGNED_Q);
    d = await ask(desktop, bot, DESKTOP_Q);
    // a room (the other surface a turn is written from): the signed turn first, so the room's newest row (its sidebar line) is unsigned
    const made = await api(desktop, "POST", "/api/groups", { name: "Fixture room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    room = made.body.group;
    rs = await ask(signed(), room, ROOM_SIGNED_Q, room.id);
    ru = await ask(unsigned(), room, ROOM_UNSIGNED_Q, room.id);
    // the busy room (NEXT r5 item 1): while the desktop's turn is held, each context's send waits on the room request queue (roomsQueue on,
    // index.ts insertRoomRequest) and then on the fallback queue (roomsQueue off, channel-queue.ts queueChannelMessage); the drains write them
    const busy = await api(desktop, "POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} desktop turn` });
    expect(busy.status, JSON.stringify(busy.body)).toBeLessThan(300);
    expect(await poll(() => existsSync(HELD), 60_000), "the room turn is held").toBe(true);
    await queue(signed(), room.id, QUEUED.signed);
    await queue(unsigned(), room.id, QUEUED.unsigned);
    expect((await api(desktop, "PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
    await queue(signed(), room.id, FALLBACK.signed);
    await queue(unsigned(), room.id, FALLBACK.unsigned);
    // while they wait, each context's pending chips (the /api/bots roster's pendingSends; the live "sends" frames are kept by the streams)
    for (const mine of ["signed", "unsigned"] as const) {
      const roster = (await api(mine === "signed" ? signed() : unsigned(), "GET", "/api/bots")).body?.pendingSends?.[room.threadId] ?? [];
      waiting[mine] = (roster as any[]).map(item => item.text as string);
    }
    writeFileSync(GATE, "go");
    queued = { signed: await committed(room.threadId, QUEUED.signed), unsigned: await committed(room.threadId, QUEUED.unsigned) };
    fallback = { signed: await committed(room.threadId, FALLBACK.signed), unsigned: await committed(room.threadId, FALLBACK.unsigned) };
    expect((await api(desktop, "PATCH", "/api/config", { features: { roomsQueue: true } })).status).toBe(200);
    // intake answers and call notes (NEXT r5 item 2), each context through the real route
    // the setup answer route is the desktop's own (route policy: a door gets 403 and writes nothing), so its answer is a desktop turn
    for (const door of [signed(), unsigned()]) expect((await api(door, "POST", `/api/bots/${INTAKE_BOT}/intake`, { messageId: "intake-card-u", text: INTAKE.unsigned })).status).toBe(403);
    const answered = await api(desktop, "POST", `/api/bots/${INTAKE_BOT}/intake`, { messageId: "intake-card-u", text: INTAKE.signed });
    expect(answered.status, JSON.stringify(answered.body)).toBe(202);
    intake = await committed(INTAKE_THREAD, INTAKE.signed, true);
    for (const mine of ["signed", "unsigned"] as const) {
      const noted = await api(mine === "signed" ? signed() : unsigned(), "POST", `/api/bots/${INTAKE_BOT}/call-note`, { durationMs: 60_000, log: [{ said: CALL[mine], outcome: "answered" }] });
      expect(noted.body, JSON.stringify(noted.body)).toEqual({ ok: true, written: true });
      call[mine] = await committed(INTAKE_THREAD, CALL[mine], true);
    }
    // a task switch back to the Help conversation broadcasts its page to every open stream (index.ts broadcastPage)
    const task = await api(desktop, "POST", `/api/bots/${bot.id}/tasks`, { title: "Other task" });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    const back = await api(desktop, "POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`);
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    await new Promise(r => setTimeout(r, 1500));
  }, 360_000);
  afterAll(async () => { signedStream?.close(); unsignedStream?.close(); await closeDoors(); });

  const ids = (rows: any[]) => rows.map(m => m.id as string);
  const seen = (rows: string[]) => ({ unsignedQuestion: rows.includes(u.question), unsignedReply: rows.includes(u.reply), signedQuestion: rows.includes(s.question), signedReply: rows.includes(s.reply) });
  const framed = (stream: SseRecorder) => stream.frames.filter(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === bot.threadId).map(f => f.message?.id as string);
  const botPage = async (headers: Record<string, string>) => ((await api(headers, "GET", "/api/bots?messages=50")).body?.bots ?? []).find((b: any) => b.id === bot.id)?.messages ?? [];
  const roomSeen = (rows: string[]) => ({ unsignedQuestion: rows.includes(ru.question), unsignedReply: rows.includes(ru.reply), signedQuestion: rows.includes(rs.question), signedReply: rows.includes(rs.reply) });
  const chipsSeen = (texts: string[]) => ({ unsignedQuestion: texts.includes(QUEUED.unsigned), unsignedReply: texts.includes(FALLBACK.unsigned),
    signedQuestion: texts.includes(QUEUED.signed), signedReply: texts.includes(FALLBACK.signed) });
  const sendsFramed = (stream: SseRecorder) => stream.frames.filter(f => f?.kind === "sends" && f.threadId === room.threadId).flatMap(f => (f.pending ?? []).map((item: any) => item.text as string));
  const pairSeen = (pairs: { signed: Pair; unsigned: Pair }) => (rows: string[]) => ({ unsignedQuestion: rows.includes(pairs.unsigned.question),
    unsignedReply: rows.includes(pairs.unsigned.reply), signedQuestion: rows.includes(pairs.signed.question), signedReply: rows.includes(pairs.signed.reply) });
  const own = (mine: "unsigned" | "signed", got: ReturnType<typeof seen>) => mine === "signed"
    ? { signedQuestion: got.signedQuestion, signedReply: got.signedReply } : { unsignedQuestion: got.unsignedQuestion, unsignedReply: got.unsignedReply };
  const other = (mine: "unsigned" | "signed", got: ReturnType<typeof seen>) => mine === "signed"
    ? { unsignedQuestion: got.unsignedQuestion, unsignedReply: got.unsignedReply } : { signedQuestion: got.signedQuestion, signedReply: got.signedReply };
  const present = (mine: "unsigned" | "signed") => mine === "signed" ? { signedQuestion: true, signedReply: true } : { unsignedQuestion: true, unsignedReply: true };
  const absent = (mine: "unsigned" | "signed") => mine === "signed" ? { unsignedQuestion: false, unsignedReply: false } : { signedQuestion: false, signedReply: false };
  const roomRows = async (headers: Record<string, string>) => ids(await history(headers, room.threadId));
  const roomPage = async (headers: Record<string, string>) => ((await api(headers, "GET", "/api/bots?messages=50")).body?.groups ?? []).find((g: any) => g.id === room.id)?.messages ?? [];
  const sidebarLines = async (headers: Record<string, string>) => {
    const roster = (await api(headers, "GET", "/api/bots?view=sidebar")).body ?? {};
    return [roster.bots?.find((b: any) => b.id === bot.id)?.sidebarLine?.messageId, roster.groups?.find((g: any) => g.id === room.id)?.sidebarLine?.messageId].filter(Boolean) as string[];
  };
  const pageFramed = (stream: SseRecorder) => stream.frames.filter(f => f?.kind === "bot" && f.bot?.id === bot.id).flatMap(f => (f.bot?.messages ?? []).map((m: any) => m.id as string));
  const roomFramed = (stream: SseRecorder) => stream.frames.filter(f => (f?.kind === "message" || f?.kind === "message.patch") && f.threadId === room.threadId).map(f => f.message?.id as string);
  /** What `mine`'s reader was handed of the OTHER context's turns on every read path (each must be all false). */
  const otherOnEveryPath = async (mine: "unsigned" | "signed", headers: Record<string, string>, stream: SseRecorder) => {
    const lines = await sidebarLines(headers);
    const roomNow = await roomRows(headers), setup = ids(await history(headers, INTAKE_THREAD));
    return {
      history: other(mine, seen(ids(await history(headers, bot.threadId)))),
      switch: other(mine, seen(ids(await history(headers, bot.threadId, "view=switch")))),
      reload: other(mine, seen(ids(await botPage(headers)))),
      live: other(mine, seen(framed(stream))),
      pageFrame: other(mine, seen(pageFramed(stream))),
      room: other(mine, roomSeen(await roomRows(headers))),
      roomPage: other(mine, roomSeen(ids(await roomPage(headers)))),
      roomLive: other(mine, roomSeen(roomFramed(stream))),
      sidebar: other(mine, seen(lines)),
      roomSidebar: other(mine, roomSeen(lines)),
      roomQueue: other(mine, pairSeen(queued)(roomNow)),
      roomFallbackQueue: other(mine, pairSeen(fallback)(roomNow)),
      // the desktop's intake answer and its closing line: withheld from the unsigned reader; the signed owner reads it (TS-QUEUE-CONTROLS)
      ...(mine === "unsigned" ? { intake: { signedQuestion: setup.includes(intake.question), signedReply: setup.includes(intake.reply) } } : {}),
      callNote: other(mine, pairSeen(call)(setup)),
      // a waiting send's chip (its words): "Question" = the room request queue's send, "Reply" = the fallback queue's
      pendingChips: other(mine, chipsSeen(waiting[mine])),
      pendingFrames: other(mine, chipsSeen(sendsFramed(stream))),
    };
  };
  const nothingOnEveryPath = (mine: "unsigned" | "signed") => Object.fromEntries(
    ["history", "switch", "reload", "live", "pageFrame", "room", "roomPage", "roomLive", "sidebar", "roomSidebar", "roomQueue", "roomFallbackQueue", "callNote", "pendingChips", "pendingFrames",
      ...(mine === "unsigned" ? ["intake"] : [])].map(k => [k, absent(mine)]));

  // Signed-reader direction (the H133 precheck3 gap): fixed by every ruling.
  it("TS-SIGNED-READER: a signed reader is handed no unsigned turn or reply on any path (history, switch, reload, live, page frame, room, room page, room live, sidebar lines)", async () => {
    expect(await otherOnEveryPath("signed", signed(), signedStream)).toEqual(nothingOnEveryPath("signed"));
  });

  it("TS-SIGNED-OWN: the signed reader's own turns and replies still show (history, reload, live, room)", async () => {
    expect({
      history: own("signed", seen(ids(await history(signed(), bot.threadId)))),
      reload: own("signed", seen(ids(await botPage(signed())))),
      live: own("signed", seen(framed(signedStream))),
      room: own("signed", roomSeen(await roomRows(signed()))),
    }).toEqual({ history: present("signed"), reload: present("signed"), live: present("signed"), room: present("signed") });
  });

  // Unsigned-reader direction: THE ONE GROUP the symmetry ruling flips (transcript-page.ts unsignedReaderLosesSignedTurns).
  it("TS-UNSIGNED-READER: an unsigned reader is handed no signed turn or reply on any path (symmetric rule, NEXT.md item 4)", async () => {
    expect(await otherOnEveryPath("unsigned", unsigned(), unsignedStream)).toEqual(nothingOnEveryPath("unsigned"));
  });

  it("TS-CONTROLS: the unsigned context still reads its own turns; the desktop owner reads every row; no row is deleted; no subject on the wire", async () => {
    const all = { unsignedQuestion: true, unsignedReply: true, signedQuestion: true, signedReply: true };
    expect({
      unsigned: own("unsigned", seen(ids(await history(unsigned(), bot.threadId)))),
      unsignedRoom: own("unsigned", roomSeen(await roomRows(unsigned()))),
      desktop: seen(ids(await history(desktop, bot.threadId))),
      desktopRoom: roomSeen(await roomRows(desktop)),
      wire: JSON.stringify([await history(desktop, bot.threadId), await roomRows(desktop), await botPage(signed())]).includes("senderSubject"),
    }).toEqual({ unsigned: present("unsigned"), unsignedRoom: present("unsigned"), desktop: all, desktopRoom: all, wire: false });
  });

  it("TS-QUEUE-CONTROLS: each context still reads its own queued sends, intake answers and call notes; the desktop owner reads all of them", async () => {
    const all = { unsignedQuestion: true, unsignedReply: true, signedQuestion: true, signedReply: true };
    const rows = async (headers: Record<string, string>) => {
      const roomNow = await roomRows(headers), setup = ids(await history(headers, INTAKE_THREAD));
      return { roomQueue: pairSeen(queued)(roomNow), roomFallbackQueue: pairSeen(fallback)(roomNow), callNote: pairSeen(call)(setup),
        intake: setup.includes(intake.question) && setup.includes(intake.reply) };
    };
    const mineOf = (mine: "signed" | "unsigned", got: Awaited<ReturnType<typeof rows>>) =>
      ({ roomQueue: own(mine, got.roomQueue), roomFallbackQueue: own(mine, got.roomFallbackQueue), callNote: own(mine, got.callNote) });
    const each = (value: object) => ({ roomQueue: value, roomFallbackQueue: value, callNote: value });
    const s = await rows(signed()), d = await rows(desktop);
    const chips = (mine: "signed" | "unsigned", stream: SseRecorder) => ({ roster: own(mine, chipsSeen(waiting[mine])), frames: own(mine, chipsSeen(sendsFramed(stream))) });
    expect({ signed: mineOf("signed", s), signedIntake: s.intake, unsigned: mineOf("unsigned", await rows(unsigned())), desktop: d,
      chips: { signed: chips("signed", signedStream), unsigned: chips("unsigned", unsignedStream) } })
      .toEqual({ signed: each(present("signed")), signedIntake: true, unsigned: each(present("unsigned")), desktop: { ...each(all), intake: true },
        chips: { signed: { roster: present("signed"), frames: present("signed") }, unsigned: { roster: present("unsigned"), frames: present("unsigned") } } });
  });

  // MAIN-RULING :27985 (a)-(c), through the real companion doors (proxy.ts:499 and browser.ts:2142 add the profile proof to every
  // request of a paired device, routes.ts pairedProfileHeaders), plus the legacy rule for rows written before 1.0.26 (H122 :21,:109).
  it("TS-DOORS: an already-paired owner phone and the owner's browser keep their full history; an unproven device sees only unsigned and legacy turns", async () => {
    const turnsSeen = (rows: string[]) => ({ ...seen(rows), desktopQuestion: rows.includes(d.question), desktopReply: rows.includes(d.reply) });
    const legacySeen = (rows: string[]) => ({ legacyQuestion: rows.includes(LEGACY.question), legacyReply: rows.includes(LEGACY.reply) });
    const read = async (door: "phone" | "demo" | "browser") => ({ ...turnsSeen(await doorRows(door, bot.threadId)), ...legacySeen(await doorRows(door, LEGACY_THREAD)) });
    const owner = { unsignedQuestion: false, unsignedReply: false, signedQuestion: true, signedReply: true, desktopQuestion: true, desktopReply: true, legacyQuestion: true, legacyReply: true };
    expect({ phone: await read("phone"), browser: await read("browser"), unproven: await read("demo") }).toEqual({
      phone: owner, browser: owner,
      unproven: { unsignedQuestion: true, unsignedReply: true, signedQuestion: false, signedReply: false, desktopQuestion: false, desktopReply: false, legacyQuestion: true, legacyReply: true },
    });
  });

  // r5 NEXT item 3: the other routes that read or write a transcript row, each through its real route, for both readers. Each own-context
  // control is the row the reader must still get, so a route that answers nothing cannot pass.
  it("TS-ROUTES: search, export, reactions, the edit route and Suggested next never reach another context's row", async () => {
    expect((await api(desktop, "PATCH", `/api/bots/${bot.id}`, { suggestNextSteps: true })).status).toBe(200);
    const asReader = async (mine: "signed" | "unsigned") => {
      const headers = mine === "signed" ? signed() : unsigned();
      const ownPair = mine === "signed" ? s : u, otherPair = mine === "signed" ? u : s;
      const ownQ = mine === "signed" ? SIGNED_Q : UNSIGNED_Q, otherQ = mine === "signed" ? UNSIGNED_Q : SIGNED_Q;
      const hits = (((await api(headers, "GET", `/api/search?q=${encodeURIComponent("context question about")}&limit=100`)).body?.hits ?? []) as any[]).map(h => h.messageId as string);
      const exported = await (await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/export?format=markdown`, { headers })).text();
      const react = async (id: string) => (await api(headers, "POST", `/api/threads/${bot.threadId}/messages/${id}/reactions`, { emoji: "+1", by: "user" })).status;
      const otherCall = call[mine === "signed" ? "unsigned" : "signed"].question;
      const edit = await api(headers, "POST", `/api/bots/${INTAKE_BOT}/messages/${otherCall}/edit`, { threadId: INTAKE_THREAD, text: `edited ${mine}` });
      return {
        search: { own: hits.includes(ownPair.question), other: hits.includes(otherPair.question) },
        export: { own: exported.includes(ownQ), other: exported.includes(otherQ) },
        reaction: { own: await react(ownPair.question), other: await react(otherPair.question), otherReply: await react(otherPair.reply) },
        editOther: edit.status,
      };
    };
    const routes = { signed: await asReader("signed"), unsigned: await asReader("unsigned") };
    // Suggested next under the newest reply (the desktop's turn): the unsigned reader is not told that reply's id; the desktop is
    const suggested = async (headers: Record<string, string>) => (await api(headers, "GET", `/api/threads/${bot.threadId}/suggested-next`)).body?.messageId === d.reply;
    const ownRoute = { search: { own: true, other: false }, export: { own: true, other: false }, reaction: { own: 200, other: 404, otherReply: 404 }, editOther: 404 };
    expect({ ...routes, suggested: { unsigned: await suggested(unsigned()), desktop: await suggested(desktop) } }).toEqual({
      signed: ownRoute, unsigned: ownRoute, suggested: { unsigned: false, desktop: true } });
  }, 180_000);

  // the signed context edits its own Help question (the edit route reruns it): the rerun's line is written as the signed context, so the
  // unsigned reader never gets it. Last of the Help-thread tests: the edit forks that conversation.
  it("TS-EDIT: an edit is written with its sender context", async () => {
    const EDITED = "Signed context edit of its own question";
    const edited = await api(signed(), "POST", `/api/bots/${bot.id}/messages/${s.question}/edit`, { threadId: bot.threadId, text: EDITED });
    expect(edited.status, JSON.stringify(edited.body)).toBe(202);
    const editPair = await committed(bot.threadId, EDITED);
    const rows = async (headers: Record<string, string>) => { const got = ids(await history(headers, bot.threadId)); return { question: got.includes(editPair.question), reply: got.includes(editPair.reply) }; };
    expect({ unsigned: await rows(unsigned()), signed: await rows(signed()), desktop: await rows(desktop) }).toEqual({
      unsigned: { question: false, reply: false }, signed: { question: true, reply: true }, desktop: { question: true, reply: true } });
  }, 180_000);

  // r7 item 0 (owner design for the Astra r6 pass-2 High): a reader's branch stays connected around the turns withheld from it. On the
  // server, per reader: every shown row's parent is its nearest shown ancestor, the leaf is the deepest shown row on the real active
  // path, and no withheld id is in any payload (rows, leaf, sidebar, live frames). The desktop owner keeps the real tree.
  it("TS-BRANCH: each reader walks a connected branch from the leaf it is handed, with no withheld id in any payload; the desktop keeps the whole tree", async () => {
    const made = await api(desktop, "POST", "/api/bots", { name: "Fixture branch", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const b = made.body.bot as { id: string; threadId: string };
    expect((await api(desktop, "PATCH", `/api/bots/${b.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    // the active path alternates the contexts: signed, unsigned, signed, unsigned; then the signed context edits its second question
    const s1 = await ask(signed(), b, "Branch signed first question"), u1 = await ask(unsigned(), b, "Branch unsigned first question");
    const s2 = await ask(signed(), b, "Branch signed second question"), u2 = await ask(unsigned(), b, "Branch unsigned second question");
    const edited = await api(signed(), "POST", `/api/bots/${b.id}/messages/${s2.question}/edit`, { threadId: b.threadId, text: "Branch signed second question, edited" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(202);
    const s3 = await committed(b.threadId, "Branch signed second question, edited");
    const pairIds = (...pairs: Pair[]) => pairs.flatMap(pair => [pair.question, pair.reply]);
    const withheld = { signed: pairIds(u1, u2), unsigned: pairIds(s1, s2, s3), desktop: [] as string[] };
    const name = Object.fromEntries(Object.entries({ s1, u1, s2, u2, s3 }).flatMap(([key, pair]) => [[pair.question, `${key}.q`], [pair.reply, `${key}.r`]]));
    const read = async (who: "signed" | "unsigned" | "desktop") => {
      const headers = who === "signed" ? signed() : who === "unsigned" ? unsigned() : desktop;
      const page = (await api(headers, "GET", `/api/threads/${b.threadId}/messages?limit=200`)).body;
      const switched = (await api(headers, "GET", `/api/threads/${b.threadId}/messages?view=switch`)).body;
      const reload = ((await api(headers, "GET", "/api/bots?messages=50")).body?.bots ?? []).find((x: any) => x.id === b.id);
      const sidebar = ((await api(headers, "GET", "/api/bots?view=sidebar")).body?.bots ?? []).find((x: any) => x.id === b.id);
      const stream = who === "signed" ? signedStream : who === "unsigned" ? unsignedStream : undefined;
      const frames = (stream?.frames ?? []).filter(f => f?.threadId === b.threadId || f?.bot?.id === b.id);
      const rows = (switched?.messages ?? []) as any[];
      const byId = new Map(rows.map(m => [m.id as string, m]));
      const path: string[] = [];
      for (let at = switched?.activeLeafId as string | null; at && byId.has(at) && path.length < 50; at = byId.get(at).parentId) path.unshift(at);
      const root = path.length ? byId.get(path[0]).parentId ?? null : "no leaf row";
      // branch navigation: the children of every shown turn row, as the client counts siblings (by parent link); a new bot's own
      // opening rows (written by the desktop, no sender context) are on every reader's path and are left out of the comparison
      const forks = Object.fromEntries([...byId.keys()].filter(id => name[id]).map(id => [name[id], rows.filter(m => m.parentId === id).map(m => name[m.id] ?? "other").sort()]).filter(([, kids]) => kids.length > 1));
      const payloads: Array<[string, unknown]> = [["page", page], ["switch", switched], ["reload", reload], ["sidebar", sidebar], ...frames.map((f): [string, unknown] => [`frame:${f.kind}`, f])];
      return {
        switchLeaf: name[switched?.activeLeafId] ?? switched?.activeLeafId, reloadLeaf: name[reload?.activeLeafId] ?? reload?.activeLeafId,
        path: path.filter(id => name[id]).map(id => name[id]), root, forks,
        withheldInPayload: [...new Set(payloads.flatMap(([where, body]) => withheld[who].filter(id => JSON.stringify(body).includes(id)).map(id => `${name[id]}@${where}`)))],
      };
    };
    expect({ signed: await read("signed"), unsigned: await read("unsigned"), desktop: await read("desktop") }).toEqual({
      signed: { switchLeaf: "s3.r", reloadLeaf: "s3.r", path: ["s1.q", "s1.r", "s3.q", "s3.r"], root: null, forks: { "s1.r": ["s2.q", "s3.q"] }, withheldInPayload: [] },
      // the real leaf (s3.r) and its parent are signed: the unsigned reader's leaf is their nearest shown ancestor, u1's reply
      unsigned: { switchLeaf: "u1.r", reloadLeaf: "u1.r", path: ["u1.q", "u1.r"], root: null, forks: {}, withheldInPayload: [] },
      desktop: { switchLeaf: "s3.r", reloadLeaf: "s3.r", path: ["s1.q", "s1.r", "u1.q", "u1.r", "s3.q", "s3.r"], root: null, forks: { "u1.r": ["s2.q", "s3.q"] }, withheldInPayload: [] },
    });
  }, 300_000);

  // r8 (Astra r7 Highs + Opus r7 self-review): the answers of the write routes are relinked like a page (send receipt, edit answer), a door
  // cannot move the shared leaf onto a row withheld from it and is handed the leaf its page would name, and a page is cut AFTER the sender
  // filter: `limit` shown rows (newest page and a branch page back), never a page of withheld rows with nothing in it.
  it("TS-ANSWERS: write answers and pages name no withheld row; a page holds `limit` shown rows; a door cannot pick a withheld branch", async () => {
    const made = await api(desktop, "POST", "/api/bots", { name: "Fixture answers", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const b = made.body.bot as { id: string; threadId: string };
    expect((await api(desktop, "PATCH", `/api/bots/${b.id}`, { computer: "off", browser: false, composio: false, suggestNextSteps: true })).status).toBe(200);
    const s1 = await ask(signed(), b, "Answers signed first question"), u1 = await ask(unsigned(), b, "Answers unsigned first question");
    // r6 NEXT item 2 (control, not a witness of the sender check: mutant SUGGEST survives both directions, the door is already answered
    // nothing by an earlier gate): Suggested next under another context's newest reply names nothing to a door; the desktop gets it
    const suggestedUnder = async (headers: Record<string, string>) => (await api(headers, "GET", `/api/threads/${b.threadId}/suggested-next`)).body?.messageId;
    const suggestedIds = { signed: await suggestedUnder(signed()), desktop: await suggestedUnder(desktop) };
    const sent = await api(signed(), "POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: "Answers signed second question", noSteer: true });
    const s2 = await committed(b.threadId, "Answers signed second question");
    // a send's answer that carries its row (a room send): the signed context writes under the unsigned context's newest room turn
    const ru2 = await ask(unsigned(), room, "Answers unsigned room question", room.id);
    const roomSent = await api(signed(), "POST", `/api/groups/${room.id}/messages`, { text: "Answers signed room send" });
    await committed(room.threadId, "Answers signed room send");
    const edited = await api(signed(), "POST", `/api/bots/${b.id}/messages/${s2.question}/edit`, { threadId: b.threadId, text: "Answers signed second question, edited" });
    const s3 = await committed(b.threadId, "Answers signed second question, edited");
    // and the other way: the newest reply is the signed context's (s3), read by the unsigned door
    const suggestedLate = { unsigned: await suggestedUnder(unsigned()), desktop: await suggestedUnder(desktop) };
    const name: Record<string, string> = Object.fromEntries(Object.entries({ s1, u1, s2, s3, ru2, ru }).flatMap(([key, pair]) => [[pair.question, `${key}.q`], [pair.reply, `${key}.r`]]));
    const leaks = (body: unknown, ids: string[]) => ids.filter(id => JSON.stringify(body ?? null).includes(id)).map(id => name[id]);
    const fromSigned = [u1.question, u1.reply], fromUnsigned = [s1.question, s1.reply, s2.question, s2.reply, s3.question, s3.reply];
    // the newest stored rows (s3's pair) are withheld from the unsigned door; the branch page back from u1's question has s1's reply on it
    const newest = (await api(unsigned(), "GET", `/api/threads/${b.threadId}/messages?limit=2`)).body;
    const back = (await api(unsigned(), "GET", `/api/threads/${b.threadId}/messages?branchFrom=${u1.question}&limit=2`)).body;
    // the signed door names u1's question (withheld from it); the unsigned door picks its own reply, whose newest child is a signed fork
    const pickWithheld = await api(signed(), "POST", `/api/bots/${b.id}/active-branch`, { threadId: b.threadId, messageId: u1.question });
    const toOld = await api(desktop, "POST", `/api/bots/${b.id}/active-branch`, { threadId: b.threadId, messageId: s2.question }), oldLeaf = (await api(desktop, "GET", `/api/threads/${b.threadId}/messages?view=switch`)).body?.activeLeafId, pickShown = await api(unsigned(), "POST", `/api/bots/${b.id}/active-branch`, { threadId: b.threadId, messageId: u1.reply });
    // the shared leaf the pick stored (desktop read): the real newest leaf below u1's reply, so later turns stay on the owner's path (r9 Fable B1)
    const storedView = (await api(desktop, "GET", `/api/threads/${b.threadId}/messages?view=switch`)).body, storedLeaf = storedView?.activeLeafId;
    // Astra r8 pass 1: the signed door switches back to its first question: the walk down crosses the withheld u1 turn to its own later turns
    const pickOwn = await api(signed(), "POST", `/api/bots/${b.id}/active-branch`, { threadId: b.threadId, messageId: s1.question });
    const storedOwn = (await api(desktop, "GET", `/api/threads/${b.threadId}/messages?view=switch`)).body?.activeLeafId;
    const named = (rows: any[] | undefined) => (rows ?? []).map(m => name[m.id] ?? "opening");
    expect({
      suggestedNext: { signed: name[suggestedIds.signed] ?? suggestedIds.signed ?? "none", desktop: name[suggestedIds.desktop] ?? suggestedIds.desktop ?? "none",
        unsignedLate: name[suggestedLate.unsigned] ?? suggestedLate.unsigned ?? "none", desktopLate: name[suggestedLate.desktop] ?? suggestedLate.desktop ?? "none" },
      sendAnswer: { status: sent.status, leaks: leaks(sent.body, fromSigned) },
      roomSendAnswer: { status: roomSent.status, row: typeof roomSent.body?.message?.id, leaks: leaks(roomSent.body, [ru2.question, ru2.reply, ru.question, ru.reply]) },
      editAnswer: { status: edited.status, parent: name[edited.body?.message?.parentId] ?? edited.body?.message?.parentId ?? "no row", leaks: leaks(edited.body, fromSigned) },
      pickWithheld: pickWithheld.status,
      pickOwnLater: { status: pickOwn.status, leaf: name[pickOwn.body?.activeLeafId] ?? pickOwn.body?.activeLeafId, stored: name[storedOwn] ?? storedOwn },
      pickShown: { status: [toOld.status, pickShown.status].join(), leaf: name[pickShown.body?.activeLeafId] ?? pickShown.body?.activeLeafId, stored: [name[oldLeaf] ?? oldLeaf, name[storedLeaf] ?? storedLeaf].join(), leaks: leaks(pickShown.body, fromUnsigned), desktopPath: ((rows: any[]) => { const at = new Map(rows.map(m => [m.id, m])), path: string[] = []; for (let id = storedLeaf; id && at.has(id) && path.length < 50; id = at.get(id).parentId) path.unshift(name[id] ?? "opening"); return path.filter(n => n !== "opening"); })(storedView?.messages ?? []) },
      newestPage: { rows: named(newest?.messages), hasMore: newest?.hasMore, leaks: leaks(newest, fromUnsigned) },
      branchBack: { rows: named(back?.messages).length, own: named(back?.messages).filter(n => n !== "opening"), leaks: leaks(back, fromUnsigned) },
    }).toEqual({
      suggestedNext: { signed: "none", desktop: "u1.r", unsignedLate: "none", desktopLate: "s3.r" },
      sendAnswer: { status: 202, leaks: [] },
      roomSendAnswer: { status: 202, row: "string", leaks: [] },
      editAnswer: { status: 202, parent: "s1.r", leaks: [] },
      pickWithheld: 404,
      pickOwnLater: { status: 200, leaf: "s3.r", stored: "s3.r" },
      pickShown: { status: "200,200", leaf: "u1.r", stored: "s2.r,s3.r", leaks: [], desktopPath: ["s1.q", "s1.r", "u1.q", "u1.r", "s3.q", "s3.r"] },
      newestPage: { rows: ["u1.q", "u1.r"], hasMore: true, leaks: [] },
      branchBack: { rows: 2, own: ["u1.q"], leaks: [] },
    });
  }, 300_000);

  // r9 (r8 NOT-WITNESSED rows): the reaction answer and the card answer relink their row like a page does; the card route and the image
  // route answer 404 for a row another context wrote, as for no card / no image. Each door's own row is the control (200, its parent).
  it("TS-ROW-ROUTES: reaction and card answers name no withheld row; a withheld card or screen capture is a 404 to a door", async () => {
    const leaksOf = (body: unknown, ids: string[]) => ids.filter(id => JSON.stringify(body ?? null).includes(id));
    // the signed context reacts to its own question, whose parent is the unsigned context's reply (Help thread: u, then s)
    const reacted = await api(signed(), "POST", `/api/threads/${bot.threadId}/messages/${s.question}/reactions`, { emoji: "+1", by: "user" });
    const card = async (headers: Record<string, string>, id: string) => {
      const got = await api(headers, "PATCH", `/api/bots/${ROWS_BOT}/cards/${id}`, { answered: true });
      return { status: got.status, parent: got.body?.message?.parentId ?? null, leaks: leaksOf(got.body, [R.qO, R.cardO, R.screenO].filter(other => other !== id)) };
    };
    const image = async (headers: Record<string, string>, id: string) => (await fetch(`${fixture.info.url}/api/threads/${ROWS_THREAD}/messages/${id}/image`, { headers })).status;
    const rowsOf = (who: Record<string, string>) => ({
      cardOwn: () => card(who, R.cardU), cardElsewhere: () => card(who, R.cardO), cardLate: () => card(who, R.cardU2),
      imageOwn: () => image(who, R.screenU), imageElsewhere: () => image(who, R.screenO),
    });
    const read = async (who: Record<string, string>) => { const r = rowsOf(who); return {
      cardOwn: await r.cardOwn(), cardElsewhere: await r.cardElsewhere(), cardLate: await r.cardLate(), imageOwn: await r.imageOwn(), imageElsewhere: await r.imageElsewhere() }; };
    const unsignedReads = await read(unsigned()), signedReads = await read(signed()), untouchedByDoors = !JSON.stringify((await history(desktop, ROWS_THREAD)).find(m => m.id === R.cardO) ?? null).includes('"answered":true'), desktopReads = await read(desktop);
    expect({
      reaction: { status: reacted.status, own: reacted.body?.message?.id === s.question, leaks: leaksOf(reacted.body, [u.question, u.reply]) },
      unsigned: unsignedReads, signed: signedReads, desktop: desktopReads, untouchedByDoors, // r9 Medium: a door's 404 PATCH wrote nothing (desktop readback)
    }).toEqual({
      reaction: { status: 200, own: true, leaks: [] }, untouchedByDoors: true,
      // the unsigned door: its own cards answer (the late card's parent is its nearest shown row, its own screen), the other context's 404
      unsigned: { cardOwn: { status: 200, parent: R.qU, leaks: [] }, cardElsewhere: { status: 404, parent: null, leaks: [] },
        cardLate: { status: 200, parent: R.screenU, leaks: [] }, imageOwn: 200, imageElsewhere: 404 },
      // the signed door holds neither context: every row here is withheld from it
      signed: { cardOwn: { status: 404, parent: null, leaks: [] }, cardElsewhere: { status: 404, parent: null, leaks: [] },
        cardLate: { status: 404, parent: null, leaks: [] }, imageOwn: 404, imageElsewhere: 404 },
      desktop: { cardOwn: { status: 200, parent: R.qU, leaks: [] }, cardElsewhere: { status: 200, parent: R.qO, leaks: [R.qO] },
        cardLate: { status: 200, parent: R.screenO, leaks: [R.screenO] }, imageOwn: 200, imageElsewhere: 200 },
    });
  }, 120_000);

  // r9 (r6 NEXT item 3): the setup flow's echo of the owner's hello answer (desktop-only /api/setup/answer, index.ts echoSetupAnswer) is
  // written as the desktop owner's turn: the signed door and the desktop read it, the unsigned door does not.
  it("TS-SETUP-ECHO: the setup answer's echo line is the desktop owner's turn (withheld from an unsigned door)", async () => {
    const WORDS = "Setup echo fixture name";
    // opening setup on the desktop seats the Chief that hosts it (index.ts seatChiefOfStaff), as the first-run panel does
    expect((await api(desktop, "GET", "/api/setup")).status).toBe(200);
    const answered = await api(desktop, "POST", "/api/setup/answer", { step: "hello", answer: WORDS });
    expect(answered.status, JSON.stringify(answered.body).slice(0, 300)).toBe(200);
    const found = await poll(async () => {
      for (const b of ((await api(desktop, "GET", "/api/bots?messages=50")).body?.bots ?? []) as any[]) {
        const row = ((b.messages ?? []) as any[]).find(m => m.role === "user" && m.text === WORDS);
        if (row) return { threadId: b.threadId as string, id: row.id as string };
      }
      return null;
    }, 20_000);
    expect(found, "the echo line is written to the Chief's conversation").not.toBeNull();
    const sees = async (headers: Record<string, string>) => ids(await history(headers, found!.threadId)).includes(found!.id);
    expect({ unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop) }).toEqual({ unsigned: false, signed: true, desktop: true });
  }, 60_000);

  // r10 (Astra r2 on bb97e10614, e): a page cursor naming a row withheld from the reader is the same 404 as a missing row; its own row pages.
  it("TS-ANCHORS: a before, around or branchFrom cursor on a withheld row is a 404 to a door; its own row and the desktop page as before", async () => {
    const cursors = async (headers: Record<string, string>, id: string) => Object.fromEntries(await Promise.all((["before", "around", "branchFrom"] as const)
      .map(async key => [key, (await api(headers, "GET", `/api/threads/${bot.threadId}/messages?limit=5&${key}=${id}`)).status] as const)));
    const all = (status: number) => ({ before: status, around: status, branchFrom: status });
    expect({
      unsignedOnSigned: await cursors(unsigned(), s.question), unsignedOnOwn: await cursors(unsigned(), u.question),
      signedOnUnsigned: await cursors(signed(), u.reply), signedOnOwn: await cursors(signed(), s.question),
      desktopOnUnsigned: await cursors(desktop, u.reply),
    }).toEqual({ unsignedOnSigned: all(404), unsignedOnOwn: all(200), signedOnUnsigned: all(404), signedOnOwn: all(200), desktopOnUnsigned: all(200) });
  }, 60_000);

  // r10 (Astra r2 a): the room is numbered (seq) and holds both contexts' turns. A door's page and its live room frames, folded by the
  // renderer's own transcript code (src/state/transcript-seq.ts applyTranscriptInput, the one the app runs), must keep every row the
  // door is shown and ask for no further page; the desktop's numbered page still folds as numbered.
  it("TS-NUMBERED: a numbered room's page and live rows are accepted by the renderer for each door (no gap from a withheld turn)", async () => {
    // the renderer's module, loaded at run time (a client file is outside the server typecheck's module rules)
    const renderer = "../src/state/transcript-seq.ts";
    const { applyTranscriptInput, nextPage } = await import(/* @vite-ignore */ renderer) as { applyTranscriptInput: (t: any, input: any) => any; nextPage: (t: any) => unknown };
    const fold = async (headers: Record<string, string>, stream?: SseRecorder) => {
      const page = (await api(headers, "GET", `/api/threads/${room.threadId}/messages?limit=200`)).body ?? {};
      let t = applyTranscriptInput({ messages: [] }, { kind: "newest", rows: page.messages ?? [], newestSeq: page.newestSeq, vouched: true, hasMore: page.hasMore });
      for (const frame of stream?.frames ?? []) if (frame?.kind === "message" && frame.threadId === room.threadId && frame.message) {
        t = applyTranscriptInput(t, { kind: "live", rows: [frame.message], newestSeq: frame.newestSeq, vouched: true });
      }
      const shown = ids(page.messages ?? []);
      return { pageRows: shown.length > 0, kept: shown.filter(id => !t.messages.some((m: { id: string }) => m.id === id)), askMore: nextPage(t) ?? null };
    };
    const desktopPage = (await api(desktop, "GET", `/api/threads/${room.threadId}/messages?limit=200`)).body ?? {};
    expect({ desktopNumbered: typeof desktopPage.newestSeq === "number", unsigned: await fold(unsigned(), unsignedStream), signed: await fold(signed(), signedStream) })
      .toEqual({ desktopNumbered: true, unsigned: { pageRows: true, kept: [], askMore: null }, signed: { pageRows: true, kept: [], askMore: null } });
  }, 60_000);

  // r10 (Astra r2 c): a door stream that is closed while a turn it is shown is written, then resumes from its cursor, is replayed the frame
  // projected for its context (or told to hydrate): never the unprojected parent naming another context's row. Runs after the stream
  // tests above (it closes the signed stream).
  it("TS-REPLAY: a signed stream that resumes after a write is replayed its own projected row, with no withheld id", async () => {
    const first = await openSse(`${fixture.info.url}/api/events`, signed());
    const hello = await first.until(f => f?.kind === "hello", 10_000);
    first.close(); signedStream.close();
    await new Promise(r => setTimeout(r, 500));
    const u2 = await ask(unsigned(), bot, "Unsigned context question while the signed stream is away");
    const s2 = await ask(signed(), bot, "Signed context question after it, read on resume");
    const back = await openSse(`${fixture.info.url}/api/events`, { ...signed(), "last-event-id": hello.cursor });
    try {
      const again = await back.until(f => f?.kind === "hello", 10_000);
      await new Promise(r => setTimeout(r, 1500));
      const replayed = back.frames.filter(f => f?.kind !== "hello");
      const row = replayed.find(f => (f?.kind === "message" || f?.kind === "message.patch") && f.message?.id === s2.question)?.message;
      const shownRows = ids(await history(signed(), bot.threadId));
      expect({
        withheldIds: [u2.question, u2.reply].filter(id => JSON.stringify(replayed).includes(id)),
        // resumed: the row is there with a parent this reader is shown; not resumed: the client hydrates (the page is projected)
        rowConnected: again.resumed === false || (row !== undefined && (row.parentId === null || shownRows.includes(row.parentId))),
      }).toEqual({ withheldIds: [], rowConnected: true });
    } finally { back.close(); }
  }, 300_000);

  it("TS-LEGACY: rows written before 1.0.26 (no sender context) stay visible to a signed, an unsigned and the desktop reader", async () => {
    const legacy = async (headers: Record<string, string>) => { const rows = ids(await history(headers, LEGACY_THREAD)); return [LEGACY.question, LEGACY.reply].every(id => rows.includes(id)); };
    expect({ signed: await legacy(signed()), unsigned: await legacy(unsigned()), desktop: await legacy(desktop) }).toEqual({ signed: true, unsigned: true, desktop: true });
  });

  // M4 (MAIN-RULING :28421, OWNER-NOTE :28422): a phone's ask is written with the subject of the paired device that sent it. The owner's
  // paired phone asks through the real door (companion browser.ts handlePhoneAsk -> POST /api/phones/self/ask); its own phone and the
  // owner's browser read the line, an unproven door does not. A demo pairing has no device subject: its ask is refused and writes nothing,
  // so no line without a subject is ever shown as the owner's. No fallback: a demo pairing reaches the route (phone-door.ts token mint).
  it("TS-PHONE-ASK: a paired phone's ask and share lines are its owner's (its phone and the owner's browser read them, an unproven door does not); a demo pairing's ask and share are refused", async () => {
    expect((await api(desktop, "PATCH", "/api/config", { features: { phoneShareAsk: true } })).status).toBe(200);
    const made = await api(desktop, "POST", "/api/bots", { name: "Phone ask fixture", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const target = made.body.bot as { id: string; threadId: string };
    expect((await api(desktop, "PATCH", `/api/bots/${target.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const words = { owner: "Owner phone asks about tomorrow", demo: "Demo pairing asks about tomorrow" };
    const phoneAsk = async (who: "owner" | "demo") => {
      const res = await fetch(`${browserUrl}/api/phones/self/ask`, { method: "POST", headers: { authorization: `Bearer ${ASK_TOKEN[who]}`, "content-type": "application/json" },
        body: JSON.stringify({ askId: `transcript-ask-${who}-0001`, botId: target.id, text: words[who] }) });
      return { status: res.status, code: (await res.json().catch(() => null) as any)?.code ?? null };
    };
    // the share route (multipart: a manifest with a note and no files, as the phone's share sheet sends one; phone-share-ask-e2e.test.ts)
    const notes = { owner: "Owner phone shares a note about tomorrow", demo: "Demo pairing shares a note about tomorrow" };
    const phoneShare = async (who: "owner" | "demo") => {
      const manifest = { shareId: `transcript-share-${who}-0001`, botId: target.id, threadId: target.threadId, note: notes[who], items: [] };
      const B = "transcript-share-boundary";
      const res = await fetch(`${browserUrl}/api/phones/self/share`, { method: "POST", headers: { authorization: `Bearer ${ASK_TOKEN[who]}`, "content-type": `multipart/form-data; boundary=${B}` },
        body: `--${B}\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(manifest)}\r\n--${B}--\r\n` });
      return { status: res.status, code: (await res.json().catch(() => null) as any)?.code ?? null };
    };
    const owner = await phoneAsk("owner"), demo = await phoneAsk("demo");
    const line = owner.status === 200 ? await committed(target.threadId, words.owner, true) : null; // a refused owner ask writes no line
    const shareOwner = await phoneShare("owner"), shareDemo = await phoneShare("demo");
    const shared = shareOwner.status === 200 ? await poll(async () => (await history(desktop, target.threadId)).find(m => m.role === "user" && String(m.text ?? "").includes(notes.owner))?.id as string | undefined ?? null, 60_000) : null;
    const read = async (rows: Promise<string[]>) => { const got = await rows; return { ask: line !== null && got.includes(line.question), share: shared !== null && got.includes(shared) }; };
    const desktopRows = await history(desktop, target.threadId);
    expect({
      owner, demo, shareOwner, shareDemo,
      phone: await read(doorRows("phone", target.threadId)), browser: await read(doorRows("browser", target.threadId)), desktop: await read(Promise.resolve(ids(desktopRows))),
      demoDoor: await read(doorRows("demo", target.threadId)), unsigned: await read(history(unsigned(), target.threadId).then(ids)),
      demoLinesWritten: desktopRows.some(m => String(m.text ?? "").includes(words.demo) || String(m.text ?? "").includes(notes.demo)),
    }).toEqual({ owner: { status: 200, code: null }, demo: { status: 403, code: "unproven" }, shareOwner: { status: 200, code: null }, shareDemo: { status: 403, code: "unproven" },
      phone: { ask: true, share: true }, browser: { ask: true, share: true }, desktop: { ask: true, share: true },
      demoDoor: { ask: false, share: false }, unsigned: { ask: false, share: false }, demoLinesWritten: false });
  }, 180_000);
});

describe("TS-SURFACES sender-bound previews, titles and queue copies", () => {
  const title = "Bluebird journal";
  const roomTitle = "Cedar notebook";
  const note = "Hidden parcel";
  const reply = "Quiet bird.";
  const readers = ["owner", "paired", "demo"] as const;
  const doors = () => ({ owner: desktop, paired: signed(), demo: unsigned() });
  const frames = new Map<string, SseRecorder["frames"]>();
  let bot: { id: string; threadId: string }, room: typeof bot;
  let cancelled: string, cancelledText: string | undefined;
  beforeAll(async () => {
    rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    bot = await boot([[["text", reply]], [["text", "Room answer."]], [["text", "Retry answer."]]], join(WS, "preview-turn"));
    const made = await api(desktop, "POST", "/api/groups", { name: "Notes", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    room = made.body.group;
    const url = `${fixture.info.url}/api/events?cards=beside`;
    const streams = await Promise.all(readers.map(r => openSse(url, doors()[r])));
    try {
      expect((await api(unsigned(), "POST", `/api/bots/${bot.id}/messages`, { text: title })).status).toBe(202);
      await streams[0]!.until(f => f.kind === "runtime" && f.event.threadId === bot.threadId && f.event.type === "turn.completed");
      const end = await api(desktop, "POST", "/api/bots", { name: "After the answer" });
      const barrier = (f: any) => f.kind === "bot" && f.bot?.id === end.body.bot.id;
      for (const [i, stream] of streams.entries()) {
        const reader = readers[i]!;
        await stream.until(barrier);
        frames.set("live" + reader, stream.frames);
        const hello = await stream.until(f => f.kind === "hello");
        stream.close();
        const resumed = await openSse(url, { ...doors()[reader], "last-event-id": hello.cursor });
        try {
          expect((await resumed.until(f => f.kind === "hello")).resumed).toBe(true);
          await resumed.until(barrier);
          frames.set("resumed" + reader, resumed.frames);
        } finally { resumed.close(); }
      }
    } finally { for (const stream of streams) stream.close(); }
    const sent = await api(signed(), "POST", `/api/groups/${room.id}/messages`, { text: roomTitle + "\n" + HOLD });
    expect(sent.status).toBe(202);
    expect(await poll(() => existsSync(HELD), 60_000)).toBe(true);
    try {
      await queue(signed(), room.id, note);
      const path = `/api/groups/${room.id}/requests`;
      const pending = (await api(desktop, "GET", path + "?open=1")).body.requests.find((r: any) => r.verb === "owner_send" && r.state === "queued");
      cancelled = pending.id;
      const result = await api(unsigned(), "POST", `${path}/${cancelled}/cancel`, {});
      expect(result.status).toBe(200);
      cancelledText = result.body.request.payloadText;
      expect((await api(desktop, "POST", `${path}/${cancelled}/retry`, {})).status).toBe(200);
    } finally { writeFileSync(GATE, "go"); }
    expect(await poll(async () => (await history(desktop, room.threadId)).some(m => m.text === note), 60_000)).toBe(true);
  }, 180_000);
  afterAll(closeDoors);

  for (const phase of ["live", "resumed"]) {
    it(`TS-PREVIEW ${phase} completion only reaches the right context`, () => {
      const shown = readers.map(r => frames.get(phase + r)!.filter(f => f.kind === "notify" && f.notification.threadId === bot.threadId).map(f => f.notification.body));
      expect(shown).toEqual([[reply], [], [reply]]);
    });
    it(`TS-TITLE ${phase} bot frames keep the first prompt private`, () => {
      const shown = readers.map(r => frames.get(phase + r)!.some(f => f.kind === "bot" && f.bot?.tasks?.some((t: any) => t.title === title)));
      expect(shown).toEqual([true, false, true]);
    });
  }
  it("TS-ROSTER bot and room keep first prompt titles in the sender context", async () => {
    const seen = await Promise.all(readers.map(async r => {
      const roster = (await api(doors()[r], "GET", "/api/bots?messages=0")).body;
      const named = (rows: any[], id: string, value: string) => rows.find(b => b.id === id).tasks.some((t: any) => t.title.startsWith(value));
      return [named(roster.bots, bot.id, title), named(roster.groups, room.id, roomTitle)];
    }));
    expect(seen).toEqual([[true, true], [false, true], [true, false]]);
  });
  it("TS-TARGET phone ask targets keep the first prompt private", async () => {
    expect((await api(desktop, "PATCH", "/api/config", { features: { phoneShareAsk: true } })).status).toBe(200);
    const shown = await Promise.all((["owner", "demo"] as const).map(async reader => {
      const res = await fetch(`${browserUrl}/api/phones/self/targets`, { headers: { authorization: `Bearer ${ASK_TOKEN[reader]}` } });
      if (reader === "demo") {
        expect(res.status).toBe(403);
        const refusal = await res.json();
        expect(refusal).toEqual({ code: "unproven", error: expect.any(String) });
        expect(JSON.stringify(refusal)).not.toContain(title);
        return null;
      }
      expect(res.status).toBe(200);
      const row = (await res.json() as any).recent.find((t: any) => t.threadId === bot.threadId);
      return row?.title;
    }));
    expect(shown).toEqual(["New task", null]);
  });
  it("TS-CANCEL a cancelled request keeps its original sender", async () => {
    const shown = await Promise.all(readers.map(async r => {
      const result = await api(doors()[r], "GET", `/api/groups/${room.id}/requests`);
      return result.body.requests.find((q: any) => q.id === cancelled).payloadText;
    }));
    expect([cancelledText, ...shown]).toEqual([undefined, note, note, undefined]);
  });
  it("TS-RETRY the room retry belongs to the original sender", async () => {
    const shown = await retryDelivery(room.threadId, note, readers.map(r => doors()[r]));
    expect(shown).toEqual([[note, "Retry answer."], [note, "Retry answer."], []]);
  });
  it("TS-TASK task pages and a switch keep automatic names private and manual names visible", async () => {
    const manual = "Shared index";
    const created = await api(desktop, "POST", `/api/bots/${bot.id}/tasks`, { title: manual });
    expect(created.status).toBe(201);
    expect((await api(desktop, "POST", `/api/bots/${bot.id}/tasks/${bot.threadId}`)).status).toBe(200);
    const shown = await Promise.all(readers.map(async r => {
      const tasks = (await api(doors()[r], "GET", `/api/bots/${bot.id}/tasks`)).body.tasks;
      const single = (await api(doors()[r], "GET", `/api/groups/${room.id}/tasks/${room.threadId}`)).body.task;
      return [tasks.some((t: any) => t.title === title), tasks.some((t: any) => t.title === manual), single.title.startsWith(roomTitle)];
    }));
    expect(shown).toEqual([[true, true, true], [false, true, true], [true, true, false]]);
  });
});

describe("TS-QUESTION", () => {
  afterAll(closeDoors);
  it("TS-QUESTION the question body stays with its card", async () => {
    const question = "Which notebook should I open?";
    const fence = { questions: [{ question, options: [{ label: "Blue" }, { label: "Green" }] }] };
    const bot = await boot([[["text", "Please choose.\n\n```murage-question\n" + JSON.stringify(fence) + "\n```\n"]]]);
    const url = fixture.info.url + "/api/events";
    const owner = await openSse(url, desktop);
    const paired = await openSse(url, signed());
    const demo = await openSse(url, unsigned());
    try {
      expect((await api(desktop, "POST", `/api/bots/${bot.id}/messages`, { text: "Pick notes" })).status).toBe(202);
      const asked = (f: any) => f.kind === "notify" && f.notification?.botId === bot.id && f.notification.kind === "question";
      await owner.until(asked, 30000);
      const end = await api(desktop, "POST", "/api/bots", { name: "After question" });
      const read = async (stream: SseRecorder) => {
        await stream.until(f => f.kind === "bot" && f.bot?.id === end.body.bot.id);
        return stream.frames.filter(asked).map(f => f.notification.body);
      };
      expect([await read(owner), await read(paired), await read(demo)]).toEqual([[question], [question], []]);
    } finally { owner.close(); paired.close(); demo.close(); }
  }, 90000);
});

describe("TS-ORDER plain busy sends", () => {
  const log = join(WS, "prompts");
  beforeAll(async () => { await boot([], undefined, log); }, 90000);
  afterAll(closeDoors);
  for (const first of ["signed", "unsigned"] as const) {
    it(`TS-ORDER ${first} first keeps prompts and echoes separate, batching its own adjacent words`, async () => {
      const made = await api(desktop, "POST", "/api/bots", { name: "Batch " + first, modelSelection: { instanceId: "help", model: "claude-sonnet-5" } });
      const { id, threadId } = made.body.bot;
      expect((await api(desktop, "PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      const mine = first === "signed" ? signed() : unsigned();
      const other = first === "signed" ? unsigned() : signed();
      const words = ["RiverPebble", "GreenBank", "SnowGarden"].map(word => word + first);
      const send = async (headers: Record<string, string>, text: string) => {
        const res = await api(headers, "POST", `/api/bots/${id}/messages`, { threadId, text });
        expect(res.status).toBe(202);
        return res.body;
      };
      rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
      try {
        await send(desktop, HOLD);
        expect(await poll(() => existsSync(HELD), 40000)).toBe(true);
        for (const [i, word] of words.entries()) expect((await send(i < 2 ? mine : other, word)).queued).toBe(true);
      } finally { writeFileSync(GATE, "go"); }
      const labels = (text: string) => words.filter(word => text.includes(word)).join("+");
      const echoes = async (headers: Record<string, string>) => (await history(headers, threadId))
        .filter(m => m.role === "bot" && m.kind === "text").map(m => labels(m.text)).filter(Boolean);
      await expect.poll(async () => {
        const state = (await api(desktop, "GET", "/api/bots?messages=0")).body;
        return !state.bots.find((b: any) => b.id === id).busy && !state.pendingSends?.[threadId]?.length && (await echoes(desktop)).length > 0;
      }, { timeout: 60000 }).toBe(true);
      const prompts = readFileSync(log, "utf8").trim().split("\n").map(line => labels(JSON.parse(line).prompt)).filter(Boolean);
      const pair = words.slice(0, 2).join("+");
      expect({ prompts, owner: await echoes(desktop), first: await echoes(mine), second: await echoes(other) })
        .toEqual({ prompts: [pair, words[2]], owner: [pair, words[2]], first: [pair], second: [words[2]] });
    }, 120000);
  }
});

describe("TS-EXPIRED", () => {
  afterAll(closeDoors);
  it("TS-EXPIRED restore expires a queued send without exposing it in the request list", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { prepareProjectTablesForRestore } = await import("./project-tables.ts");
    rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    const bot = await boot([[["text", "Room reply."]]]);
    const room = (await api(desktop, "POST", "/api/groups", { name: "Archive", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    const note = "Return the notebook";
    expect((await api(desktop, "POST", `/api/groups/${room.id}/messages`, { text: HOLD })).status).toBe(202);
    expect(await poll(() => existsSync(HELD), 40000)).toBe(true);
    try {
      await queue(unsigned(), room.id, note);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try {
        db.exec("PRAGMA busy_timeout=10000");
        db.exec("BEGIN IMMEDIATE");
        prepareProjectTablesForRestore(db, { groups: [room], botIds: new Set([bot.id]), now: Date.now() });
        db.exec("COMMIT");
      } finally { db.close(); }
      const payload = async (headers: Record<string, string>) => {
        const rows = (await api(headers, "GET", `/api/groups/${room.id}/requests`)).body.requests;
        return rows.filter((r: any) => r.state === "expired" && r.verb === "owner_send").map((r: any) => r.payloadText).filter(Boolean);
      };
      expect([await payload(desktop), await payload(signed()), await payload(unsigned())]).toEqual([[note], [], [note]]);
    } finally { writeFileSync(GATE, "go"); }
  }, 90000);
});

describe("TS-DETAIL", () => {
  afterEach(closeDoors);
  it.each(["prior notice", "paired before the question"])("TS-DETAIL the owner's phone previews only its own question. A demo phone gets a generic notice for its turn and no owner notice (%s)", async pairing => {
    const { DatabaseSync } = await import("node:sqlite");
    const { randomUUID } = await import("node:crypto");
    const { GENERIC_TEXT } = await import("../shared/mobile-push.ts");
    const questions = ["Which garden is open?", "Which orchard is open?"];
    const bot = await boot(questions.map(question => [["text", "Choose.\n\n```murage-question\n" + JSON.stringify({
      questions: [{ question, options: [{ label: "Blue" }, { label: "Green" }] }],
    }) + "\n```\n"]]), join(WS, "push-turn-" + pairing));
    const { openPhoneDoor } = await import("./testing/paired-phone-door.ts");
    const door = await openPhoneDoor(fixture.info.url, token());
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=10000");
      const bind = db.prepare("INSERT INTO push_bindings (binding_id, device_id, publisher_token, created_at, preview_content) VALUES (?,?,?,?,1)");
      const register = async (credential: "own" | "demo") => {
        const phone = await door.pair(credential), bindingId = randomUUID();
        bind.run(bindingId, phone.deviceId, randomUUID(), Date.now());
        const detail = door.registry().issuePushTokens(phone.deviceId, bindingId)!.detail;
        return { phone, bindingId, detail };
      };
      const owner = await register("own"), demo = await register("demo");
      const read = ({ phone, detail }: typeof owner, ref: string) => phone.bearer(detail, "GET", `/api/mobile/push/${ref}`);
      if (pairing === "paired before the question") {
        for (const phone of [owner, demo]) expect((await read(phone, "pending")).status).toBe(200);
      }
      const events = db.prepare("SELECT event_ref FROM push_events WHERE binding_id=? AND thread_id=? AND kind='question'");
      for (const [i, headers] of [unsigned(), signed()].entries()) {
        const target = i === 0 ? bot : (await api(desktop, "POST", "/api/bots", { name: "Orchard", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } })).body.bot;
        expect((await api(headers, "POST", `/api/bots/${target.id}/messages`, { text: "Ask about the park" })).status).toBe(202);
        const event = (phone: typeof owner) => events.get(phone.bindingId, target.threadId) as { event_ref: string } | undefined;
        const row = await poll(() => event(owner), 30000);
        expect(row).toBeTruthy();
        expect(await read(owner, row!.event_ref)).toMatchObject({ status: 200, body: { body: i === 0 ? GENERIC_TEXT.question.body : questions[1] } });
        const other = event(demo);
        if (i === 0) {
          expect(other).toBeTruthy();
          expect(await read(demo, other!.event_ref)).toMatchObject({ status: 200, body: { body: GENERIC_TEXT.question.body } });
          expect(await read(owner, other!.event_ref)).toMatchObject({ status: 404, body: { code: "unavailable" } });
        } else expect(other).toBeUndefined();
        expect(await read(demo, row!.event_ref)).toMatchObject({ status: 404, body: { code: "unavailable" } });
      }
    } finally { db.close(); await door?.close(); }
  }, 120000);
});

describe("TS-FLAT titles and previews outside task records", () => {
  const title = "Distant river";
  const reply = "Quiet lake.";
  const own = "Orchard visit";
  let bot: { id: string; threadId: string };
  let before: any, after: any;
  beforeAll(async () => {
    bot = await boot([[["text", reply]], [["text", "Hello orchard."]]], join(WS, "flat-turn"));
    const chats = async () => {
      const response = await fetch(`${phoneUrl}/api/chats`, { headers: { authorization: PHONE } });
      expect(response.status).toBe(200);
      const page = await response.json() as any;
      return [...page.chats, ...(page.pinned ?? [])].find(c => c.threadId === bot.threadId);
    };
    for (const [headers, text, answer] of [[unsigned(), title, reply], [signed(), own, "Hello orchard."]] as const) {
      expect((await api(headers, "POST", `/api/bots/${bot.id}/messages`, { text, noSteer: true })).status).toBe(202);
      expect(await poll(async () => (await history(desktop, bot.threadId)).some(m => m.text === answer), 40000)).toBe(true);
      if (text === title) before = await chats();
      else after = await chats();
    }
  }, 120000);
  afterAll(closeDoors);
  it("TS-CHAT a paired chat list shows its own snippet without a foreign title or preview", () => {
    expect([before.title, before.snippet ?? "", after.title, after.snippet]).toEqual(["New task", "", "New task", "Hello orchard."]);
  });
  it("TS-FIND a permitted search hit does not reveal the first prompt", async () => {
    const titleOf = async (headers: Record<string, string>) => (await api(headers, "GET", "/api/search?q=Orchard")).body.hits.find((h: any) => h.threadId === bot.threadId)?.task;
    expect([await titleOf(desktop), await titleOf(signed())]).toEqual([title, "New task"]);
  });
  it("TS-EXPORT an export does not reveal another context's first prompt in the filename or title", async () => {
    const res = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/export?format=markdown`, { headers: signed() });
    const text = res.headers.get("content-disposition") + "\n" + await res.text();
    expect([text.includes(own), text.includes(title)]).toEqual([true, false]);
  });
  it("TS-CONTINUE a continued task and both activity rows retain the first prompt's audience", async () => {
    const next = await api(desktop, "POST", `/api/threads/${bot.threadId}/continue`, { nonce: "continued-river" });
    expect(next.status).toBe(200);
    const read = async (headers: Record<string, string>) => {
      const tasks = await api(headers, "GET", `/api/bots/${bot.id}/tasks`);
      const has = async (threadId: string, label: string) => (await history(headers, threadId))
        .some(m => m.tool?.name === label);
      return [tasks.body.tasks.find((t: any) => t.threadId === next.body.threadId)?.title,
        await has(bot.threadId, `Continued in ${title} (continued)`), await has(next.body.threadId, `Continued from ${title}`)];
    };
    const visible = [`${title} (continued)`, true, true];
    expect([await read(desktop), await read(unsigned()), await read(signed())]).toEqual([visible, visible, ["New task", false, false]]);
  });
});

describe("TS-NEXT continued history", () => {
  const log = join(WS, "continued-prompts");
  const title = "BlueCanyon";
  const own = "GreenCove";
  let bot: { id: string; threadId: string };
  const send = async (threadId: string, text: string, headers = desktop) => {
    expect((await api(headers, "POST", `/api/bots/${bot.id}/messages`, { threadId, text })).status).toBe(202);
    expect(await poll(async () => {
      const roster = (await api(desktop, "GET", "/api/bots?messages=0")).body;
      return !roster.bots.find((b: any) => b.id === bot.id).busy && (await history(desktop, threadId)).some(m => m.role === "user" && m.text === text);
    }, 40000)).toBe(true);
  };
  const continued = async (nonce: string) => {
    const next = await api(desktop, "POST", `/api/threads/${bot.threadId}/continue`, { nonce });
    expect(next.status).toBe(200);
    return next.body.threadId as string;
  };
  beforeAll(async () => {
    bot = await boot([], undefined, log, `
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
      const { makeAskDriver } = await import(${JSON.stringify(new URL("./testing/fake-ask-driver.ts", import.meta.url).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver("antigravity"));
      cfg.instances.alternate={driver:"antigravity",displayName:"Alternate"};
    `);
    await send(bot.threadId, title, unsigned());
    await send(bot.threadId, own);
  }, 90000);
  afterAll(closeDoors);
  it("TS-LOAN a new chat receives only its sender's earlier words", async () => {
    const next = await continued("loan-river");
    await send(next, "CarryOnHere");
    const prompt = String(JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1)!).prompt);
    expect(["CarryOnHere", own, title].map(word => prompt.includes(word))).toEqual([true, true, false]);
  }, 60000);
  it("TS-NOTICE an engine switch keeps the earlier title with its sender", async () => {
    const next = await continued("notice-river");
    const engine = (await api(desktop, "GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "alternate");
    const modelSelection = { instanceId: engine.instanceId, model: engine.models.options[0]?.id || engine.models.default };
    expect((await api(desktop, "PATCH", `/api/bots/${bot.id}/tasks/${next}`, { modelSelection })).status).toBe(200);
    await send(next, "Start with a clean page");
    const notice = async (headers: Record<string, string>) => (await history(headers, next))
      .filter(m => m.tool?.name === `This chat's earlier history from ${title} can't be shared with this bot's current engine.`).length;
    expect([await notice(desktop), await notice(unsigned()), await notice(signed())]).toEqual([1, 1, 0]);
  }, 60000);
});

describe("TS-ROOM-COPY", () => {
  const title = "CedarCounty";
  const note = "Hidden parcel";
  const answer = "Retry answer.";
  const own = "Orchard visit";
  let room: { id: string; threadId: string }, response: any;
  beforeAll(async () => {
    rmSync(GATE, { force: true }); rmSync(HELD, { force: true });
    const bot = await boot([[["text", "Room answer."]], [["text", answer]], [["text", "Hello orchard."]]], join(WS, "room-copy"));
    room = (await api(desktop, "POST", "/api/groups", { name: "Notes", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    const path = `/api/groups/${room.id}`;
    expect((await api(unsigned(), "POST", path + "/messages", { text: title + "\n" + HOLD })).status).toBe(202);
    expect(await poll(() => existsSync(HELD), 40000)).toBe(true);
    try {
      await queue(unsigned(), room.id, note);
      const old = (await api(desktop, "GET", path + "/requests?open=1")).body.requests.find((r: any) => r.verb === "owner_send" && r.state === "queued");
      expect((await api(desktop, "POST", path + "/requests/" + old.id + "/cancel", {})).status).toBe(200);
      const retry = await api(signed(), "POST", path + "/requests/" + old.id + "/retry", {});
      expect(retry.status).toBe(200);
      response = retry.body.request;
    } finally { writeFileSync(GATE, "go"); }
    expect(await poll(async () => (await history(desktop, room.threadId)).some(m => m.text === answer), 40000)).toBe(true);
    expect((await api(signed(), "POST", path + "/messages", { text: own })).status).toBe(202);
    expect(await poll(async () => (await history(desktop, room.threadId)).some(m => m.text === own), 40000)).toBe(true);
  }, 120000);
  afterAll(closeDoors);
  it("TS-EMPTY an unsigned retry and reply stay unsigned when retried by a paired reader", async () => {
    const read = async (headers: Record<string, string>) => (await history(headers, room.threadId))
      .filter(m => m.text === note || m.text === answer).map(m => m.text);
    expect([response.verb, response.payloadText, await read(desktop), await read(unsigned()), await read(signed())])
      .toEqual(["owner_send", undefined, [note, answer], [note, answer], []]);
  });
  it("TS-GROUP-FIND a visible room hit keeps the earlier title private", async () => {
    const read = async (headers: Record<string, string>) => (await api(headers, "GET", "/api/search?q=Orchard")).body.hits
      .find((h: any) => h.threadId === room.threadId)?.task;
    expect([(await read(desktop))?.includes(title), await read(signed())]).toEqual([true, "New task"]);
  });
  it("TS-GROUP-EXPORT a room export keeps the earlier title private", async () => {
    const res = await fetch(`${fixture.info.url}/api/threads/${room.threadId}/export?format=markdown`, { headers: signed() });
    const text = res.headers.get("content-disposition") + "\n" + await res.text();
    expect([text.includes(own), text.includes(title)]).toEqual([true, false]);
  });
});

describe("TS-INBOX", () => {
  afterAll(closeDoors);
  it("TS-INBOX the owner's devices list every chat with its title, a reader without the owner's proof gets no list", async () => {
    const title = "BlueHarbour";
    const question = "Which notebook is open?";
    const fence = { questions: [{ question, options: [{ label: "Blue" }, { label: "Green" }] }] };
    const bot = await boot([[["text", "Please choose.\n\n```murage-question\n" + JSON.stringify(fence) + "\n```\n"]]]);
    expect((await api(unsigned(), "POST", `/api/bots/${bot.id}/messages`, { text: title })).status).toBe(202);
    const pairedTitle = "GreenOrchard";
    const paired = (await api(desktop, "POST", "/api/bots", { name: "Library", modelSelection: { instanceId: "help", model: "claude-sonnet-5" } })).body.bot;
    expect((await api(signed(), "POST", `/api/bots/${paired.id}/messages`, { text: pairedTitle })).status).toBe(202);
    const shown = async (headers: Record<string, string>) => {
      const result = await api(headers, "GET", "/api/inbox");
      const items = JSON.stringify(result.body.items ?? []);
      const body = JSON.stringify(result.body);
      return [result.status, items.includes(title), items.includes(pairedTitle),
        body.includes(title), body.includes(pairedTitle), body.includes(question)];
    };
    expect(await poll(async () => (await shown(desktop)).slice(1, 3).every(Boolean), 40000)).toBe(true);
    expect([await shown(desktop), await shown(unsigned()), await shown(signed())]).toEqual([
      [200, true, true, true, true, false],
      [404, false, false, false, false, false],
      [200, true, true, true, true, false],
    ]);
  }, 90000);
});

async function retryDelivery(threadId: string, note: string, readers: Record<string, string>[]) {
  const read = async (headers: Record<string, string>) => (await history(headers, threadId))
    .filter(m => m.text === note || m.text === "Retry answer.").map(m => m.text);
  await poll(async () => (await read(desktop)).includes("Retry answer."), 40000);
  return Promise.all(readers.map(read));
}
