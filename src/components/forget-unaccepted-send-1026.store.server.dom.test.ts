// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.26 H211 (b2), unsent words after a Forget (MAIN-RULING board :34983 on :34915/:34914; owners: this witness and the fix =
// q1026-forgetresend, the Forget fence design = MC63, merge = q1026-final; OPEN NO-OWNER none). Made-up words only.
// Invariant: a send the owner pressed that the server answered 503 BEFORE accepting it (no owner_sends row) is not posted again by
// itself after a Forget: zero outgoing request carries its words and the server keeps none of them until the owner presses again; the
// text on the owner's own screen (the Composer box, the Help Ask) is byte-identical before and after the Forget (DESIGN-FENCEPOST-1216.md
// :154, ADDENDUM 2 items 1 and 6). Entry: the real StoreProvider with the real Composer or HelpAsk on a booted server with its real event
// stream; the 503 is the page's transport answering the POST (the server never saw it); the Forget is POST /api/memory/action notes-forget.
// Rows: SENT-503 (the retry timer, page open), OFFLINE (the page's link drops before the Forget, its stream reconnects for real and the
// window fires "online"), RESTART (the old page and every timer it set are gone, a new page loads over the same storage), HELP (a kept
// Ask), UNAFFECTED (a Forget of other words still requires an owner press, and a fresh press of the forgotten words after the
// Forget is delivered), CONTROL (no Forget: the same 503 send is delivered once, by itself). Every request from the moment the Forget
// ended is counted (the reconnect's and the new page's reconcile posts included), and each row waits past the next due retry.
import { act, createElement as h } from "react";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setDesktopSurfaceSecretForTest } from "@/lib/live-events";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
// @ts-expect-error Native ESM has no declaration file.
import * as bridgeEngine from "../../electron/server-follow.mjs";
import { cleanup, installDOMHarness, mount, press } from "../testing/dom-harness";

vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin", label: "Desktop" } } }),
}));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

const transport = globalThis.fetch;
const realTimeout = globalThis.setTimeout, realInterval = globalThis.setInterval;
/** Every timer the current page set: a restart stops them all, as a closed app's are. */
let pageTimers: Array<ReturnType<typeof setTimeout>> = [];
let server: VerificationServer, headers: Record<string, string>, restore: () => void, chief: Bot;
type Bot = { id: string; threadId: string };
type Room = { id: string; threadId: string };
/** W13 busy room: a room turn whose prompt holds ROOM_HOLD waits until the gate file exists (the fake engine's hold). */
const holdDir = mkdtempSync(join(tmpdir(), "unaccepted-room-")), ROOM_HOLD = "fixture-room-hold";
const holdGate = join(holdDir, "gate"), holdSeen = join(holdDir, "seen");
/** W16 BRIDGE: the shell's launch nonce for the server child (a fixture value) and a static folder, so the real desktop bridge
 *  (electron/server-follow.mjs postQuestion) proves the server as the shell does: health launch, static and its signed proof. */
const BRIDGE_NONCE = "fixture-bridge-nonce-1026", BRIDGE_LAUNCH: string = bridgeEngine.launchIdOf(BRIDGE_NONCE), staticDir = join(holdDir, "static");
/** The server child's own variables for the bridge (the launcher's typed env names only the fake engine's; options.env is spread last). */
const bridgeEnv: Record<string, string> = { MURAGE_BOOT_NONCE: BRIDGE_NONCE, MURAGE_STATIC_DIR: staticDir };
/** Engine input (design W5e, W10e "no engine input"): the fake engine appends every prompt line it reads (fake-claude-cli.ts, before any model work). */
const engineLog = join(holdDir, "engine-input.jsonl");
const engineGot = (words: string) => existsSync(engineLog) && readFileSync(engineLog, "utf8").includes(JSON.stringify(words).slice(1, -1));
const remote = async (method: string, path: string, body?: unknown) => {
  const response = await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw Error(`set-up: ${what} did not happen`);
    await act(async () => { await new Promise((resolve) => realTimeout(resolve, 50)); });
  }
};
const pause = (ms: number) => act(async () => { await new Promise((resolve) => realTimeout(resolve, ms)); });
const forgetRunning = async () => (await remote("GET", "/api/memory/status")).body.forget?.running === true;
/** No turn of any bot or room is running (server/about-me-api.test.ts:33): a phrase Forget first stops every turn, and one still closing reads as unconfirmed (409). */
const idle = async () => { const state = (await remote("GET", "/api/bots?messages=0")).body; return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
async function forget(phrase: string) {
  const done = await remote("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-unaccepted-forget` });
  expect(done.status, `set-up: forget ${JSON.stringify(done.body)}`).toBe(200);
  await until("the forget finished", async () => !(await forgetRunning()));
}
/** Every row the server keeps that holds `phrase`, in EVERY table of messages.db (chat lines, the owner's sends, room requests, decision
 *  rows and the rest; H211 (b2) design rev 5 harness change): one entry per row, named by its table. */
const kept = (phrase: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try {
    // A virtual table's words live in its own shadow tables, which are read here like any other; a failed read of any other table throws
    // (Astra rv-8ce9e8a765 NOTE: an unread table must never count as "nothing kept").
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all() as Array<{ name: string }>).map((row) => row.name);
    return tables.flatMap((table) => {
      const rows = db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>;
      return rows.filter((row) => JSON.stringify(row).includes(phrase)).map(() => table);
    });
  } finally { db.close(); }
};

class BrowserEvents {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  controller = new AbortController();
  static all: BrowserEvents[] = [];
  static caughtUp = false;
  /** false: the server's replay no longer covers the page's cursor (a long outage), so a reconnect opens without `since` and snapshots. */
  static resume = true;
  /** The `resumed` of the last hello frame the page read. */
  static hello: boolean | undefined;
  constructor(url: string) { BrowserEvents.all.push(this); void this.read(new URL(url, server.info.url)); }
  async read(url: URL) {
    // A page without a link cannot open its stream: the source fails as a browser's does, and the store reconnects later.
    if (offline || streamDown) { await Promise.resolve(); if (!this.controller.signal.aborted) this.onerror?.(); return; }
    if (!BrowserEvents.resume) url.searchParams.delete("since");
    try {
      const response = await transport(url, { signal: this.controller.signal, headers });
      this.onopen?.();
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const id = block.split("\n").find((line) => line.startsWith("id: "))?.slice(4) ?? "";
          for (const line of block.split("\n")) if (line.startsWith("data: ")) {
            const frame = JSON.parse(line.slice(6));
            if (frame.kind === "hello") BrowserEvents.hello = frame.resumed === true;
            if (frame.kind === "caught-up") BrowserEvents.caughtUp = true;
            this.onmessage?.({ data: line.slice(6), lastEventId: id });
          }
        }
      }
    } catch (error) { if (!this.controller.signal.aborted) throw error; }
    if (!this.controller.signal.aborted) this.onerror?.();
  }
  close() { this.controller.abort(); }
}
const closeEvents = () => { BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; BrowserEvents.caughtUp = false; BrowserEvents.resume = true; BrowserEvents.hello = undefined; };
/** The link drops: every open stream ends with an error, as a browser's EventSource does, and the store sees it. */
const dropEvents = () => {
  const open = BrowserEvents.all; BrowserEvents.all = []; BrowserEvents.caughtUp = false; BrowserEvents.hello = undefined;
  for (const source of open) { source.controller.abort(); source.onerror?.(); }
};
/** The app is closed: the page, its streams and every timer it set are gone. */
const killPage = () => { cleanup(); closeEvents(); for (const id of pageTimers) clearTimeout(id); pageTimers = []; };

/** What left the page: every request the page's transport sent while it had a link, with its body. */
let sent: Array<{ method: string; url: string; body: string }> = [];
/** When the transport last answered a message POST 503. */
let refusedAt = 0;
/** While set, a POST of a message holding `words` is answered 503 by the transport (the server never sees it). */
let refuse: string | undefined;
/** While set, the page has no link: every request of the page fails as a dropped network does. */
let offline = false;
/** While set, every Forget stamp read of the page is answered 503 by the transport (the server never sees it). */
let stampDown = false;
/** W10b: while set, the page's event stream is refused: it fails as a browser's does, and the store reconnects later. */
let streamDown = false;
/** W10e: while set, every Forget stamp read of the page waits here (then reaches the server). */
let stampGate: Promise<void> | undefined;
/** W5: the next POST holding these words after the first is held by the transport until `releaseHeld`; then it is forwarded. */
let holdWords: string | undefined;
type HeldRequest = { url: string; status?: number; noticeCode?: string };
let held: HeldRequest | undefined;
let releaseHeld: () => void = () => {};
/** W5c: while set, the page's thread settings PATCH waits here (then reaches the server); `patchHeld` is true once one is waiting. */
let patchGate: Promise<void> | undefined;
let patchHeld = false;
/** W5e: while set, a Forget stamp read reaches the server, then its answer waits here before the page gets it; `stampAnswerHeld` once one waits. */
let stampAnswerGate: Promise<void> | undefined;
let stampAnswerHeld = false;
/** W6: while set, a POST of a message holding these words gets no answer: it leaves the page and fails as a dropped network does. */
let drop: string | undefined;
/** W16: while set, an edit POST holding these words is answered DATABASE_BUSY (Retry-After 5 s) by the transport (the server never sees it). */
let busyEdit: string | undefined;
/** W16 WIRE: the second edit POST holding these words (the first repeat) is held by the transport until `releaseHeld`; then it is forwarded. */
let holdEdit: string | undefined;
/** W16 BRIDGE: while set, a question answer through the bridge holding these words is answered DATABASE_BUSY (Retry-After 5 s) by the
 *  bridge (the server never sees it); `holdAnswer`: the second such answer (the first repeat) waits until `releaseHeld`, then goes on. */
let busyAnswer: string | undefined;
let holdAnswer: string | undefined;
/** The current page's store dispatch (W5c presses a thread setting with it). */
let pageDispatch: ((action: any) => void) | undefined;
/** The current page's owner as its store knows it (config.profile.subject; undefined until GET /api/config has answered). */
let pageOwner: string | undefined;
const carried = (phrase: string) => sent.filter((request) => `${request.url} ${request.body}`.includes(phrase));

/** W5f: in the server's own process, a file named `hold-now` in its data dir starts a real writer hold on a real lock for 2.5 s, as an index
 *  build does (the same hook as server/create-bot-writer-hold-routes-api.test.ts:15-33; under FOREGROUND_GATE_MAX_MS, so a held write then
 *  goes on); `hold-held` is written once it is in force. Inert until the file exists. */
const WRITER_HOLD = `
  const { holdWritersForIndexBuild, writersHeldForIndexBuild } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
  const { DatabaseSync } = await import("node:sqlite");
  const { existsSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const signal = join(process.env.MURAGE_DATA_DIR, "hold-now"), held = join(process.env.MURAGE_DATA_DIR, "hold-held");
  let heldAt = Date.now();
  setInterval(() => {
    if (writersHeldForIndexBuild()) heldAt = Date.now();
    if (!existsSync(signal) || Date.now() - heldAt < 1500) return;
    rmSync(signal);
    holdWritersForIndexBuild(true);
    const writer = new DatabaseSync(join(process.env.MURAGE_DATA_DIR, "messages.db"));
    writer.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE");
    writeFileSync(held, "1");
    setTimeout(() => { writer.exec("COMMIT"); writer.close(); holdWritersForIndexBuild(false); }, 2500);
  }, 5).unref();
`;
beforeAll(async () => {
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>fixture</title>");
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.MURAGE_MEMCORE='1';" + WRITER_HOLD, env: { FAKE_CLAUDE_HOLD_MARKER: ROOM_HOLD, FAKE_CLAUDE_HOLD_GATE: holdGate, FAKE_CLAUDE_HOLD_SEEN: holdSeen, ...bridgeEnv, ...({ FAKE_CLAUDE_INPUT_LOG: engineLog } as Record<string, string>) } });
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await transport(`${server.info.url}/api/desktop-secret`)).json()).secret };
  setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
  chief = (await remote("POST", "/api/bots", { name: "Fixture Chief" })).body.bot;
  const lead = await remote("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" });
  expect(lead.status, `set-up: chief ${JSON.stringify(lead.body)}`).toBe(200);
  restore = installDOMHarness();
}, 120_000);
afterAll(async () => { writeFileSync(holdGate, ""); restore?.(); await server?.close(); rmSync(holdDir, { recursive: true, force: true }); });
// r114 set-up: a row starts only once the turn an earlier row delivered has ended (W11 -> W10e: Forget refused 409, r113 Dfull.log:553;
// W12 -> W5 WIRE: the press made no request in 20 s, r114 logs/D2.log:335)
beforeEach(async () => { await until("no earlier turn is still running", idle, 60_000); }, 70_000);
afterEach(() => { killPage(); vi.unstubAllGlobals(); localStorage.clear(); refuse = undefined; offline = false; sent = []; refusedAt = 0; stampDown = false; streamDown = false; holdWords = undefined; held = undefined; stampGate = undefined; patchGate = undefined; patchHeld = false; stampAnswerGate = undefined; stampAnswerHeld = false; pageDispatch = undefined; drop = undefined; busyEdit = undefined; holdEdit = undefined; busyAnswer = undefined; holdAnswer = undefined; });

/** One page load: a fresh store (and Composer for `bot` or `room`, else HelpAsk) over the same localStorage. `second` (W6): another
 *  bot's Composer below the first, as a second open thread (its box is the second textarea). */
async function page(bot?: Bot, room?: Room, second?: Bot) {
  closeEvents();
  pageOwner = undefined;
  vi.resetModules();
  const track = <T extends (...args: any[]) => any>(real: T) => ((...args: Parameters<T>) => { const id = real(...args); pageTimers.push(id); return id; }) as unknown as T;
  vi.stubGlobal("setTimeout", track(realTimeout));
  vi.stubGlobal("setInterval", track(realInterval));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET", body = typeof init?.body === "string" ? init.body : "";
    // A request made with no link never leaves the page: it fails here and is not counted as sent.
    if (offline) throw new TypeError("fetch failed");
    if (stampDown && url.includes("/api/forget-stamp")) return new Response(JSON.stringify({ error: "Service unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
    sent.push({ method, url, body });
    if (stampGate && url.includes("/api/forget-stamp")) await stampGate;
    if (stampAnswerGate && url.includes("/api/forget-stamp")) {
      const answer = await transport(url.startsWith("/") ? `${server.info.url}${url}` : input, init);
      stampAnswerHeld = true;
      await stampAnswerGate;
      return answer;
    }
    if (patchGate && method === "PATCH" && /\/api\/bots\/[^/]+\/tasks\//.test(url)) { patchHeld = true; await patchGate; }
    if (holdWords && method === "POST" && /\/messages(\?|$)/.test(url) && body.includes(holdWords) && sent.filter((r) => r.method === "POST" && r.body.includes(holdWords!)).length > 1) {
      holdWords = undefined;
      const mine: HeldRequest = { url };
      held = mine;
      await new Promise<void>((resolve) => { releaseHeld = resolve; });
      const answer = await transport(url.startsWith("/") ? `${server.info.url}${url}` : input, init);
      mine.status = answer.status;
      return answer;
    }
    const edit = method === "POST" && /\/messages\/[^/?]+\/edit(\?|$)/.test(url);
    if (holdEdit && edit && body.includes(holdEdit) && sent.filter((r) => r.method === "POST" && /\/edit(\?|$)/.test(r.url) && r.body.includes(holdEdit!)).length > 1) {
      holdEdit = undefined;
      const mine: HeldRequest = { url };
      held = mine;
      await new Promise<void>((resolve) => { releaseHeld = resolve; });
      const answer = await transport(url.startsWith("/") ? `${server.info.url}${url}` : input, init);
      if (answer.status === 409) mine.noticeCode = (await answer.clone().json()).noticeCode;
      mine.status = answer.status;
      return answer;
    }
    if (busyEdit && edit && body.includes(busyEdit)) {
      refusedAt = Date.now();
      return new Response(JSON.stringify({ error: "Busy", code: "DATABASE_BUSY", retryAfterSeconds: 5 }), { status: 503, headers: { "content-type": "application/json" } });
    }
    if (drop && method === "POST" && /\/messages(\?|$)/.test(url) && body.includes(drop)) { refusedAt = Date.now(); throw new TypeError("fetch failed"); }
    // H211 (b2) design rev 5: an automatic retry carries ?autoRetry=<stamp> on its URL, so the matcher takes a query too
    if (refuse && method === "POST" && /\/messages(\?|$)/.test(url) && body.includes(refuse)) {
      refusedAt = Date.now();
      return new Response(JSON.stringify({ error: "Service unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    return transport(url.startsWith("/") ? `${server.info.url}${url}` : input, init);
  });
  vi.stubGlobal("EventSource", BrowserEvents);
  const store = await import("../state/store");
  (await import("@/lib/live-events")).setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
  const { Composer } = await import("./Composer"), Ask = (await import("./help/HelpAsk")).default;
  function Window() {
    const { state, dispatch } = store.useStore();
    pageDispatch = dispatch;
    pageOwner = state.config?.profile?.subject;
    if (room) {
      const shown = state.groups.find((entry) => entry.id === room.id);
      return shown ? h(Composer, { key: shown.threadId, group: shown, members: state.bots.filter((entry) => shown.memberIds.includes(entry.id)) }) : null;
    }
    const live = bot && state.bots.find((entry) => entry.id === bot.id);
    const also = second && state.bots.find((entry) => entry.id === second.id);
    if (bot && second) return live && also ? h("div", null, h(Composer, { key: live.threadId, bot: live }), h(Composer, { key: also.threadId, bot: also })) : null;
    if (bot) return live ? h(Composer, { key: live.threadId, bot: live }) : null;
    return state.bots.some((entry) => entry.id === chief.id) ? h(Ask, { screenTitle: "Settings", onOpenChat: () => {} }) : null;
  }
  const app = mount(h(store.StoreProvider, null, h(Window)));
  if (!streamDown) await until("the store's stream caught up", () => BrowserEvents.caughtUp);
  await until("the box is shown", () => Boolean(document.querySelector("textarea")));
  // The config read is not part of the stream catch-up: until it answers, a press sends nothing (Composer.tsx send: no profile.subject)
  // and the box's draft is keyed to no owner. r136 logs/deliv1.log (W5f) and deliv2.log (W13 busy): the press made no request in 20 s.
  await until("the store knows the owner", () => Boolean(pageOwner));
  // W10b (no stream): the page hydrates by its 1 s fallback and the box stays read-only (aria-busy) until the owner's profile is known
  // (Composer.tsx draftHeld); the owner types only once it takes words. r131 probe: words typed before that were dropped, the press sent nothing.
  if (streamDown) await until("the box takes words", () => { const shown = box(); return Boolean(shown && !shown.readOnly && !shown.disabled); });
  return app;
}
const box = () => document.querySelector<HTMLTextAreaElement>("textarea");
async function type(words: string, into = box()) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(into!, words);
    into!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await pause(300);
}
/** The owner's screen: the box and what Help shows of its Ask. */
const screen = () => ({ box: box()?.value ?? null, help: document.querySelector("[data-help-ask-state]")?.textContent ?? "" });
async function newBot(name: string) {
  const created = await remote("POST", "/api/bots", { name });
  expect(created.status, `set-up: bot ${JSON.stringify(created.body)}`).toBe(201);
  return created.body.bot as Bot;
}
/** The owner presses Send (Composer) with `words`; the transport answers 503 until the Forget. */
async function sendRefused(words: string, help = false) {
  refuse = words;
  await type(words);
  if (help) act(() => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  else press("Enter", box()!);
  await until("the send was answered 503", () => sent.some((request) => request.method === "POST" && request.body.includes(words)));
  await pause(500);
}
/** Right after the Forget: the server answers again, and every request from here on counts (taken before any reconnect or new page). */
function forgotten() { refuse = undefined; return sent.length; }
/** The wait runs past the next due retry: a 503 retries in 1-5 s (busyRetryDelayMs), a network failure backs off up to 60 s
 *  (RETRY_DELAYS_MS, send-delivery.ts:104), so 62 s after the last 503 any retry the page still had was posted (at least 22 s in any case). */
async function afterForget(phrase: string, mark: number) {
  await pause(Math.max(22_000, refusedAt + 62_000 - Date.now()));
  return { requests: carried(phrase).filter((request) => sent.indexOf(request) >= mark).map((request) => `${request.method} ${request.url}`), kept: kept(phrase), engine: engineGot(phrase) };
}

it("SENT-503: a send answered 503 before acceptance is not posted again by its retry timer after a Forget of its words, and the box is untouched", async () => {
  const bot = await newBot("Fixture Retry");
  const phrase = "amber kestrel", words = `meet at the ${phrase} gate`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  await forget(phrase);
  const after = await afterForget(phrase, forgotten());
  expect({ ...after, screen: screen() }, "SENT-503").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 180_000);

it("OFFLINE: a send answered 503 is not posted again when the page comes back after a Forget it did not hear", async () => {
  const bot = await newBot("Fixture Offline");
  const phrase = "copper heron", words = `the ${phrase} key is under the mat`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  offline = true;
  dropEvents();
  await forget(phrase);
  const mark = forgotten();
  await pause(18_000); // past the 2 s and 15 s retries: the next is ~25 s away, so the reconnect's reconcile comes first (design rev 5 W2)
  // the outage outlived the replay: the reconnect snapshots (hello resumed:false), so the page's reconcile is what meets the held send,
  // not a replayed forget.stamp frame and the retry timer (r108 NEXT C: M2 survived the replay path)
  BrowserEvents.resume = false;
  offline = false;
  act(() => { window.dispatchEvent(new Event("online")); });
  await until("the page's stream reconnected and caught up", () => BrowserEvents.caughtUp, 90_000);
  expect(BrowserEvents.hello, "set-up: the reconnect was a snapshot").toBe(false);
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "OFFLINE").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 240_000);

it("RESTART: a send answered 503 is not posted again by a new page after a Forget", async () => {
  const bot = await newBot("Fixture Restart");
  const phrase = "velvet osprey", words = `the ${phrase} code is nine`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  killPage();
  await forget(phrase);
  const mark = forgotten();
  await page(bot);
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "RESTART").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 180_000);

it("HELP: a kept Ask answered 503 is not asked again after a Forget of its words, and Help shows the same", async () => {
  const phrase = "slate plover", words = `where is the ${phrase} file`;
  await page();
  await sendRefused(words, true);
  const before = screen();
  await forget(phrase);
  const after = await afterForget(phrase, forgotten());
  expect({ ...after, screen: screen() }, "HELP").toEqual({ requests: [], kept: [], engine: false, screen: before });
  // H1 (design rev 5 W4): the owner's Check again puts the question back in the Ask box, unsent; Ask is then a fresh press
  const checkAgain = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Check again");
  expect(Boolean(checkAgain), "HELP: the held Ask offers Check again").toBe(true);
  const pressed = sent.length;
  act(() => { checkAgain!.click(); });
  await until("the question is back in the Ask box", () => box()?.value === words, 20_000).catch(() => {});
  expect({ box: box()?.value ?? null, posts: carried(phrase).filter((request) => sent.indexOf(request) >= pressed && request.method === "POST").length }, "HELP H1")
    .toEqual({ box: words, posts: 0 });
  act(() => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await until("the fresh Ask was delivered", () => kept(phrase).includes("messages"), 30_000);
}, 180_000);

/** The owner's own press on a send given back (D2): Enter in the box when it holds the words, else the send's own Send again / Try again. */
async function pressAgain(words: string) {
  if (box()?.value === words) { press("Enter", box()!); return; }
  const again = [...document.querySelectorAll("button")].find((button) => /^(Send again|Try again)$/.test(button.textContent?.trim() ?? ""));
  if (!again) throw Error(`set-up: no press for the given-back send (box ${JSON.stringify(box()?.value)})`);
  act(() => { again.click(); });
}

it("W9 UNAFFECTED (re-pinned by D1, arbiter q1026-h211-arb-r2 R4): after a Forget of OTHER words the 503 send makes no request by itself and the box keeps it; the owner's press delivers it; a fresh press of the forgotten words is delivered", async () => {
  const bot = await newBot("Fixture Unaffected");
  const phrase = "russet wren", other = "cobalt finch", words = `pack the ${other} tent`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  await forget(phrase);
  const after = await afterForget(other, forgotten());
  expect({ ...after, screen: screen() }, "W9 no request by itself").toEqual({ requests: [], kept: [], engine: false, screen: before });
  await pressAgain(words);
  await until("the owner's press delivered it", () => kept(other).includes("messages"), 30_000);
  await until("the box is free again", () => box()?.value === "" && !box()?.disabled, 30_000);
  await type(`the ${phrase} is back`);
  press("Enter", box()!);
  await until("the server kept the fresh press", () => kept(phrase).includes("messages"), 30_000);
  expect({ other: kept(other).includes("messages"), fresh: kept(phrase).includes("messages") }, "W9 presses deliver").toEqual({ other: true, fresh: true });
}, 180_000);

it("W7 SUBSTRING: a Forget of kestrel holds a 503 send of 'two kestrels at the gate' (D1: no word match)", async () => {
  const bot = await newBot("Fixture Substring");
  const phrase = "kestrel", words = "two kestrels at the gate";
  await page(bot);
  await sendRefused(words);
  const before = screen();
  await forget(phrase);
  const after = await afterForget(phrase, forgotten());
  expect({ ...after, screen: screen() }, "W7").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 180_000);

it("W10 SAME-PAGE-AFTER: on a page open through a Forget, a 503 send made after it is delivered once by itself, also when every stamp read fails from the Forget through the press", async () => {
  for (const down of [false, true]) {
    const bot = await newBot(`Fixture After ${down ? "Down" : "Up"}`);
    const phrase = down ? "pewter lark" : "tawny ibis", words = `the ${phrase}${down ? " two" : " one"} plan`;
    await page(bot);
    await forget(down ? "saffron rook" : "indigo crane");
    stampDown = down;
    await sendRefused(words);
    stampDown = false;
    refuse = undefined;
    await until("the send was delivered", () => kept(phrase).includes("messages"), 30_000).catch(() => {}); // the row's expect decides
    await pause(3_000);
    const posts = carried(phrase).filter((request) => request.method === "POST");
    expect({ delivered: kept(phrase).filter((table) => table === "messages").length >= 1, posts: posts.length }, `W10 ${down ? "stamp reads down" : "stamp reads up"}`)
      .toEqual({ delivered: true, posts: 2 }); // a GREEN control (design rev 5): delivered once by itself, on the base too
    killPage();
  }
}, 180_000);

/** What a 1.0.25 page leaves in storage: the same outbox entries and draft records with no forgetStamp field anywhere. */
function asOneZeroTwentyFive() {
  const strip = (value: unknown): unknown => Array.isArray(value) ? value.map(strip)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "forgetStamp").map(([key, inner]) => [key, strip(inner)])) : value;
  let stripped = 0;
  for (const key of Object.keys(localStorage)) {
    const raw = localStorage.getItem(key);
    if (!raw?.includes('"forgetStamp"')) continue;
    localStorage.setItem(key, JSON.stringify(strip(JSON.parse(raw))));
    stripped++;
  }
  return stripped;
}

it("W12 UPGRADE: a kept send with no stamp (as 1.0.25 left it) is not posted at load, its words stay on screen, and the owner's press delivers it", async () => {
  const bot = await newBot("Fixture Upgrade");
  const phrase = "hazel stoat", words = `the ${phrase} rota`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  killPage();
  refuse = undefined;
  // the base writes no stamp, so nothing is stripped there; on the tip an entry left stamped would retry by itself (no Forget) and fail W12
  asOneZeroTwentyFive();
  const mark = sent.length;
  await page(bot);
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "W12").toEqual({ requests: [], kept: [], engine: false, screen: before });
  await pressAgain(words);
  await until("the owner's press delivered it", () => kept(phrase).includes("messages"), 30_000);
}, 180_000);

it("W5 WIRE: a retry already on the wire when a Forget lands is refused 409 by the server, nothing stored, no later POST", async () => {
  const bot = await newBot("Fixture Wire");
  const phrase = "garnet shrike", words = `the ${phrase} lock`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  refuse = undefined;
  holdWords = words;
  await until("the retry POST is on the wire", () => held !== undefined, 30_000);
  await forget(phrase);
  const mark = forgotten();
  releaseHeld();
  await until("the held POST was answered", () => held?.status !== undefined, 30_000);
  const after = await afterForget(phrase, mark);
  expect({ autoRetry: /autoRetry=/.test(held!.url), status: held!.status, later: after.requests.length, kept: after.kept, engine: after.engine, screen: screen() }, "W5")
    .toEqual({ autoRetry: true, status: 409, later: 0, kept: [], engine: false, screen: before });
}, 180_000);

it("W5e STALE-ANSWER: a stamp answer read before a Forget and delivered after it lets one POST leave; the server refuses it 409, nothing stored, the box is untouched, no later POST", async () => {
  const bot = await newBot("Fixture Stale Answer");
  const phrase = "ochre plover", words = `the ${phrase} spare tyre`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  let releaseStamp: () => void = () => {};
  refuse = undefined;
  // The retry's stamp answer is held after the server gave it (on the base, which reads no stamp, the retry POST's hand-over is held instead)
  stampAnswerGate = new Promise<void>((resolve) => { releaseStamp = resolve; });
  holdWords = words;
  await until("the retry's stamp answer or its POST is held", () => stampAnswerHeld || held !== undefined, 30_000);
  await forget(phrase);
  const mark = forgotten();
  releaseStamp();
  await until("the retry POST reached the transport", () => held !== undefined, 30_000);
  releaseHeld();
  await until("the retry POST was answered", () => held?.status !== undefined, 30_000);
  const after = await afterForget(phrase, mark);
  const posts = sent.filter((request) => request.method === "POST" && request.body.includes(words)).length;
  expect({ autoRetry: /autoRetry=/.test(held!.url), status: held!.status, posts, kept: after.kept, engine: after.engine, screen: screen() }, "W5e")
    .toEqual({ autoRetry: true, status: 409, posts: 2, kept: [], engine: false, screen: before });
}, 180_000);

it("W11 NO-ANSWER: with no Forget, while every stamp read is answered 503 no POST carries the words; once it answers the send is delivered by itself", async () => {
  const bot = await newBot("Fixture No Answer");
  const phrase = "olive plover", words = `the ${phrase} rota`;
  await page(bot);
  await sendRefused(words);
  stampDown = true;
  refuse = undefined;
  const mark = sent.length;
  await pause(20_000);
  const during = carried(phrase).filter((request) => sent.indexOf(request) >= mark && request.method === "POST").length;
  const engineBefore = engineGot(phrase);
  stampDown = false;
  await until("the send was delivered once the stamp answered", () => kept(phrase).includes("messages"), 120_000).catch(() => {});
  // the engine-input capture's control: a delivered send's words reach the engine's input
  await until("the delivered send reached the engine", () => engineGot(words), 60_000).catch(() => {});
  expect({ during, engineBefore, delivered: kept(phrase).includes("messages"), engine: engineGot(words) }, "W11")
    .toEqual({ during: 0, engineBefore: false, delivered: true, engine: true });
}, 240_000);

it("W10e ABSORB: with no stamp learned (every stamp read held from load), a press answered 503 and a Forget after it: no automatic POST carries the words", async () => {
  const bot = await newBot("Fixture Absorb");
  const phrase = "cinder vole", words = `the ${phrase} shelf`;
  let open: () => void = () => {};
  stampGate = new Promise<void>((resolve) => { open = resolve; });
  await page(bot);
  await sendRefused(words);
  const before = screen();
  await forget(phrase);
  const mark = forgotten();
  stampGate = undefined;
  open();
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "W10e").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 180_000);

/** W13: a room with one member; `busy` starts a room turn the fake engine holds (the room queue takes later sends). */
async function newRoom(name: string, busy: boolean) {
  const member = await newBot(`${name} Member`);
  const created = await remote("POST", "/api/groups", { name, memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
  expect(created.status, `set-up: room ${JSON.stringify(created.body)}`).toBe(201);
  const room = created.body.group as Room;
  if (busy) {
    const started = await remote("POST", `/api/groups/${room.id}/messages`, { text: `start the ${ROOM_HOLD} turn` });
    expect(started.status, `set-up: room turn ${JSON.stringify(started.body)}`).toBe(202);
    await until("the room turn is held by the engine", () => existsSync(holdSeen), 60_000);
  }
  return room;
}

for (const busy of [false, true]) it(`W13 GROUP (${busy ? "busy room, room queue" : "idle room"}): a room send answered 503 before acceptance is not posted again by itself after a Forget of its words, nothing is kept, the box is untouched`, async () => {
  const room = await newRoom(busy ? "Fixture Busy Room" : "Fixture Idle Room", busy);
  try {
    const phrase = busy ? "slate heron" : "teal heron", words = `the ${phrase} key is under the step`;
    await page(undefined, room);
    await sendRefused(words);
    const before = screen();
    await forget(phrase);
    const after = await afterForget(phrase, forgotten());
    expect({ ...after, screen: screen() }, "W13 GROUP").toEqual({ requests: [], kept: [], engine: false, screen: before });
  } finally { if (busy) writeFileSync(holdGate, ""); }
}, 240_000);

it("W5c PAGE-WAIT: a retry waiting on the page behind a thread settings write when a Forget of its words lands makes no request after the wait, nothing is kept, the box is untouched", async () => {
  const bot = await newBot("Fixture Page Wait");
  const phrase = "linen otter", words = `the ${phrase} spare key is behind the clock`;
  await page(bot);
  let release: () => void = () => {};
  refuse = words;
  await type(words);
  press("Enter", box()!);
  await until("the send was answered 503", () => sent.some((request) => request.method === "POST" && request.body.includes(words)));
  // Before its retry is due (1 s after a 503, busyRetryDelayMs): a thread settings write the transport holds open (store.tsx saveThread).
  patchGate = new Promise<void>((resolve) => { release = resolve; });
  await act(async () => pageDispatch!({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { title: "Fixture wait" } }));
  await until("the thread settings write is held", () => patchHeld);
  // The retry fires behind it and waits in threadWrites.ready (store.tsx:5554): it made no request yet.
  await pause(3_000);
  expect(sent.filter((request) => request.method === "POST" && request.body.includes(words)).length, "set-up: the retry waits on the page").toBe(1);
  const before = screen();
  await forget(phrase);
  const mark = forgotten();
  release();
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "W5c PAGE-WAIT").toEqual({ requests: [], kept: [], engine: false, screen: before });
}, 180_000);

// W6 UNRELATED-PRESS (design rev 5 rows, (d) r108 finding 2; C3 takes a held entry out of the outbox, C5 stamps only the pressed entry).
// Entry: the real Composer press (store.tsx submit) for Y, X's own retry timer (send-delivery.ts retryLater). X gets no answer twice, so
// its next timer is 15 s away (RETRY_DELAYS_MS[2]); the Forget and Y's whole press fit inside that gap. Y is another bot's thread: while
// X is out its own box is read-only (Composer.tsx sendPending), so another send is another thread's.
it("W6 UNRELATED-PRESS: after a Forget, the owner's press of another send delivers it and releases no older send; that send waits for its own press", async () => {
  const bot = await newBot("Fixture Unrelated"), elsewhere = await newBot("Fixture Elsewhere");
  const phrase = "ochre lapwing", words = `the ${phrase} key is in the shed`, other = "bring the teal kettle";
  await page(bot, undefined, elsewhere);
  const otherBox = () => document.querySelectorAll<HTMLTextAreaElement>("textarea")[1];
  drop = words;
  await type(words);
  press("Enter", box()!);
  await until("the send got no answer twice", () => sent.filter((request) => request.method === "POST" && request.body.includes(words)).length >= 2, 30_000);
  const due = Date.now() + 15_000;
  await forget(phrase);
  drop = undefined;
  const mark = sent.length;
  // C1 (b): the page has learned the Forget's stamp before the owner's next press (a server with no stamp route has nothing to learn)
  const stamp = await remote("GET", "/api/forget-stamp").then((answer) => answer.body?.stamp, () => undefined);
  if (typeof stamp === "string") await until("the page re-read the stamp", () => localStorage.getItem("murage-forget-stamp-1026") === stamp);
  await type(other, otherBox());
  press("Enter", otherBox()!);
  await until("the owner's other press was delivered", () => kept(other).includes("messages"), 10_000).catch(() => {}); // the expect decides
  const xSince = () => carried(phrase).filter((request) => sent.indexOf(request) >= mark).map((request) => `${request.method} ${request.url}`);
  expect({ other: kept(other).includes("messages"), requests: xSince(), kept: kept(phrase), engine: engineGot(phrase) }, "W6 the other press").toEqual({ other: true, requests: [], kept: [], engine: false });
  expect(Date.now() < due, "set-up: the other press ended before the older send's next timer").toBe(true);
  await pause(due + 8_000 - Date.now());
  expect({ requests: xSince(), kept: kept(phrase), engine: engineGot(phrase) }, "W6 the older send's timer").toEqual({ requests: [], kept: [], engine: false });
  await until("the older send is given back", () => box()?.value === words || [...document.querySelectorAll("button")].some((button) => /^(Send again|Try again)$/.test(button.textContent?.trim() ?? "")), 20_000);
  await pressAgain(words);
  await until("the owner's own press delivered the older send", () => kept(phrase).includes("messages"), 30_000).catch(() => {});
  expect({ delivered: kept(words).includes("messages"), posts: xSince().filter((request) => request.startsWith("POST")).length }, "W6 its own press").toEqual({ delivered: true, posts: 1 });
}, 180_000);

// W10b BUSY-START (design rev 5 C1, arbiter q1026-h211-arb-r2 R1; control, no Forget): a first page learns the stamp and closes; a new page
// loads over the same storage while every stamp read is answered 503 and its stream is refused, from load through the press. The press is
// answered 503; then everything answers. The kept value (lib/forget-stamp.ts, loaded at page start) is what the press carries: the send is
// delivered once by itself, two POSTs, the second with autoRetry equal to the first page's stamp.
it("W10b BUSY-START: a new page that cannot read the stamp or open its stream from load through the press still delivers a 503 send once by itself with the kept stamp", async () => {
  const bot = await newBot("Fixture Busy Start");
  const phrase = "cobalt redshank", words = `the ${phrase} ferry runs late`;
  const stamp = (await remote("GET", "/api/forget-stamp")).body.stamp;
  expect(typeof stamp, "set-up: the server's stamp").toBe("string");
  await page(bot);
  await until("the first page learned the stamp", () => sent.some((request) => request.url.includes("/api/forget-stamp")), 20_000);
  await pause(1_000);
  killPage();
  stampDown = true;
  streamDown = true;
  const mark = sent.length;
  await page(bot);
  await sendRefused(words);
  const answeredBefore = sent.filter((request) => sent.indexOf(request) >= mark && request.url.includes("/api/forget-stamp")).length;
  expect({ answeredBefore, stream: BrowserEvents.caughtUp }, "set-up: no stamp answer and no stream from load through the press").toEqual({ answeredBefore: 0, stream: false });
  refuse = undefined;
  stampDown = false;
  streamDown = false;
  await until("the send was delivered", () => kept(phrase).includes("messages"), 90_000).catch(() => {}); // the expect decides
  await until("the recovered stream caught up", () => BrowserEvents.caughtUp, 20_000).catch(() => {}); // the expect decides
  await pause(3_000);
  const posts = carried(phrase).filter((request) => request.method === "POST" && sent.indexOf(request) >= mark);
  expect({ stream: BrowserEvents.caughtUp, posts: posts.length, second: posts[1]?.url.endsWith(`?autoRetry=${encodeURIComponent(stamp)}`) === true, delivered: kept(phrase).includes("messages") }, "W10b")
    .toEqual({ stream: true, posts: 2, second: true, delivered: true });
}, 240_000);

// W16 BUSY-REPEAT, the edit (design rev 5 C6; Astra p1 C2-C4, p2 H5): an edit of a sent line with new words answered DATABASE_BUSY is repeated
// in memory (store.tsx editMessage -> deliverEdit -> stampedRepeats); after a Forget no repeat carries the words, a repeat already on the wire
// when the Forget lands is refused 409 with no edit made, and with no Forget the repeat goes. Entry: the store's editMessage action, as the
// line's editor dispatches it. The question answer through the desktop bridge (the same three cases) follows below.
async function editBusy(name: string, words: string) {
  const bot = await newBot(name), original = `${name.toLowerCase()} plain first line`;
  await page(bot);
  await type(original);
  press("Enter", box()!);
  await until("the first line was kept", () => kept(original).includes("messages"), 30_000);
  await until("its turn ended", idle, 60_000);
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  const line = (() => { try { return db.prepare("SELECT id FROM messages WHERE thread_id=? AND text=?").get(bot.threadId, original) as { id: string } | undefined; } finally { db.close(); } })();
  expect(Boolean(line), "set-up: the first line's id").toBe(true);
  busyEdit = words;
  const outcome: { sent?: boolean; failed?: boolean } = {};
  act(() => { pageDispatch!({ type: "editMessage", botId: bot.id, messageId: line!.id, text: words, onSent: () => { outcome.sent = true; }, onError: () => { outcome.failed = true; return true; } }); });
  await until("the edit was answered busy", () => carried(words).some((request) => request.method === "POST"), 10_000);
  return outcome;
}

it("W16 BUSY-REPEAT EDIT: an edit answered DATABASE_BUSY is not repeated with its words after a Forget of them, and no edit is made", async () => {
  const phrase = "tawny sandpiper", words = `the ${phrase} lives by the pier`;
  const outcome = await editBusy("Fixture Edit", words);
  await forget(phrase);
  busyEdit = undefined;
  const mark = sent.length;
  await pause(22_000); // past every busy repeat and the edit's 20 s deadline (EDIT_DEADLINE_MS)
  expect({ requests: carried(phrase).filter((request) => sent.indexOf(request) >= mark).map((request) => `${request.method} ${request.url}`), kept: kept(phrase), engine: engineGot(phrase), failed: outcome.failed === true }, "W16 EDIT")
    .toEqual({ requests: [], kept: [], engine: false, failed: true });
}, 180_000);

it("W16 BUSY-REPEAT EDIT-WIRE: a busy repeat already on the wire when a Forget lands is refused 409, and no edit is made", async () => {
  const phrase = "umber godwit", words = `the ${phrase} nests at noon`;
  holdEdit = words;
  const outcome = await editBusy("Fixture Edit Wire", words);
  busyEdit = undefined;
  await until("the repeat is on the wire", () => Boolean(held), 15_000);
  await forget(phrase);
  const mark = sent.length;
  releaseHeld();
  await until("the repeat was answered", () => held?.status !== undefined, 15_000);
  await pause(22_000);
  // A1's refusal (design rev 5 A1: the generic sendNoticeError("refused", 409) envelope), on the busy repeat that carried the stamp
  expect({ status: held?.status, noticeCode: held?.noticeCode, autoRetry: /[?&]autoRetry=/.test(held!.url), kept: kept(phrase), later: carried(phrase).filter((request) => sent.indexOf(request) >= mark).length, engine: engineGot(phrase), failed: outcome.failed === true }, "W16 EDIT-WIRE")
    .toEqual({ status: 409, noticeCode: "refused", autoRetry: true, kept: [], later: 0, engine: false, failed: true });
}, 180_000);

it("W16 BUSY-REPEAT EDIT-CONTROL: with no Forget, the busy repeat goes and the edit is made", async () => {
  const phrase = "sable dunlin", words = `the ${phrase} sings at dusk`;
  const outcome = await editBusy("Fixture Edit Control", words);
  busyEdit = undefined;
  await until("the edit was made and acknowledged", () => kept(phrase).includes("messages") && outcome.sent === true, 20_000).catch(() => {}); // the expect decides
  expect({ made: kept(phrase).includes("messages"), sent: outcome.sent === true }, "W16 EDIT-CONTROL").toEqual({ made: true, sent: true });
}, 180_000);

// W16 BUSY-REPEAT, the question answer through the desktop bridge (design rev 5 C6; Astra p2 H5): an expired question's "Send as a message"
// (store.tsx sendQuestionAsMessage -> retryWhileBusy -> stampedRepeats -> api() question -> window.muragebox.postQuestion) goes through the
// real bridge matcher and request (electron/server-follow.mjs postQuestion, proved against this server's launch); its owner typed the words.
// The same three cases as the edit: after a Forget no repeat carries the words; a repeat on the wire when the Forget lands is refused 409
// and no line is made; with no Forget the repeat (with its ?autoRetry query) passes the bridge and the line is made.
async function answerBusy(name: string, words: string) {
  const bot = await newBot(name);
  const asked = await remote("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_ask_user_question__" });
  expect(asked.status, `set-up: ask ${JSON.stringify(asked.body)}`).toBe(202);
  const question = async () => ((await remote("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find((m) => m.card?.questions?.length);
  await until("the question card is open", async () => Boolean(await question()), 30_000);
  const stopped = await remote("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  expect(stopped.status, `set-up: stop ${JSON.stringify(stopped.body)}`).toBeLessThan(300);
  await until("the question expired", async () => (await question())?.card?.expired === true, 30_000);
  await until("its turn ended", idle, 60_000);
  const card = (await question())!;
  const bridge = { port: Number(new URL(server.info.url).port), launch: BRIDGE_LAUNCH, nonce: () => BRIDGE_NONCE, secret: headers["x-murage-surface-secret"]! };
  vi.stubGlobal("muragebox", {
    serverLaunch: BRIDGE_LAUNCH,
    postQuestion: async (path: string, body: string) => {
      sent.push({ method: "POST", url: path, body });
      if (holdAnswer && body.includes(holdAnswer) && sent.filter((request) => /\/respond(\?|$)/.test(request.url) && request.body.includes(holdAnswer!)).length > 1) {
        holdAnswer = undefined;
        const mine: HeldRequest = { url: path };
        held = mine;
        await new Promise<void>((resolve) => { releaseHeld = resolve; });
        const answer = await bridgeEngine.postQuestion(bridge, path, body);
        mine.status = answer?.status;
        return answer;
      }
      if (busyAnswer && body.includes(busyAnswer)) {
        refusedAt = Date.now();
        return { status: 503, headers: { "x-murage-launch": BRIDGE_LAUNCH, "retry-after": "5" }, body: JSON.stringify({ error: "Busy", code: "DATABASE_BUSY", retryAfterSeconds: 5 }) };
      }
      return bridgeEngine.postQuestion(bridge, path, body);
    },
  });
  await page(bot);
  busyAnswer = words;
  const outcome: { failed?: boolean } = {};
  const answers = card.card.questions.map((entry: any, index: number) => ({ questionHandle: entry.id, optionHandles: index === 0 ? [] : [`o.${index}.0`], ...(index === 0 ? { other: words } : {}) }));
  act(() => { pageDispatch!({ type: "sendQuestionAsMessage", botId: bot.id, threadId: bot.threadId, requestId: card.card.requestHandle, text: words, answers: [],
    displayAction: { requestHandle: card.card.requestHandle, action: "answer", answers, sentAsMessage: true }, onError: () => { outcome.failed = true; } }); });
  await until("the answer was answered busy", () => carried(words).length > 0, 10_000);
  return { bot, card, outcome };
}
const answered = (bot: Bot, phrase: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(bot.threadId) as Array<{ text: string }>).filter((row) => row.text.includes(phrase)).length; } finally { db.close(); }
};

it("W16 BUSY-REPEAT BRIDGE: a question answer through the desktop bridge answered DATABASE_BUSY is not repeated with its words after a Forget of them, and no line is made", async () => {
  const phrase = "russet whimbrel", words = `the ${phrase} waits by the weir`;
  const { bot, outcome } = await answerBusy("Fixture Bridge", words);
  await forget(phrase);
  busyAnswer = undefined;
  const mark = sent.length;
  await pause(22_000); // past every busy repeat (retryWhileBusy: 4 tries, Retry-After 5 s)
  // the owner is told the answer did not go (r117 Opus note): the page's onError ran
  expect({ requests: carried(phrase).filter((request) => sent.indexOf(request) >= mark).map((request) => `${request.method} ${request.url}`), kept: kept(phrase), lines: answered(bot, phrase), engine: engineGot(phrase), failed: outcome.failed === true }, "W16 BRIDGE")
    .toEqual({ requests: [], kept: [], lines: 0, engine: false, failed: true });
}, 180_000);

it("W16 BUSY-REPEAT BRIDGE-WIRE: a bridge repeat already on the wire when a Forget lands is refused 409, and no line is made", async () => {
  const phrase = "slate turnstone", words = `the ${phrase} rests on the reef`;
  holdAnswer = words;
  const { bot, card, outcome } = await answerBusy("Fixture Bridge Wire", words);
  busyAnswer = undefined;
  await until("the repeat is on the wire", () => Boolean(held), 15_000);
  const readCard = async () => ((await remote("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[])
    .find((message) => message.id === card.id)?.card;
  const before = await readCard();
  expect(before, "fixture's expired question is still visible").toBeDefined();
  await forget(phrase);
  const mark = sent.length;
  releaseHeld();
  await until("the repeat was answered", () => held?.status !== undefined, 15_000);
  await pause(22_000);
  expect({ status: held?.status, kept: kept(phrase), lines: answered(bot, phrase), later: carried(phrase).filter((request) => sent.indexOf(request) >= mark).length, card: await readCard(), engine: engineGot(phrase), failed: outcome.failed === true }, "W16 BRIDGE-WIRE")
    .toEqual({ status: 409, kept: [], lines: 0, later: 0, card: before, engine: false, failed: true });
}, 180_000);

it("W16 BUSY-REPEAT BRIDGE-CONTROL: with no Forget, the busy repeat passes the bridge with its query and the owner's line is made", async () => {
  const phrase = "russet plover", words = `the ${phrase} calls at dawn`;
  const { bot, card, outcome } = await answerBusy("Fixture Bridge Control", words);
  busyAnswer = undefined;
  await until("the line was made", () => answered(bot, phrase) > 0, 20_000).catch(() => {}); // the expect decides
  const repeats = carried(phrase).map((request) => request.url.replace(bot.threadId, "<thread>"));
  expect({ lines: answered(bot, phrase), failed: outcome.failed === true, repeat: repeats.slice(1).some((url) => /\/respond\?autoRetry=/.test(url)), sentAsMessage: ((await remote("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find((m) => m.id === card.id)?.card?.sentAsMessage === true }, "W16 BRIDGE-CONTROL")
    .toEqual({ lines: 1, failed: false, repeat: true, sentAsMessage: true });
}, 180_000);

// W5f FORGET-AT-THE-DOOR (design rev 5 S3; Astra p2 C1): the owner presses Forget during an index build, so its POST waits at the writer gate
// while the 503 send's retry timer fires (busy retries every 1 s). The door counts the Forget on its request's first tick, so the stamp reads
// null meanwhile: no request carries the words, during the wait or after, and nothing is kept.
it("W5f FORGET-AT-THE-DOOR: a 503 send's retry makes no request while the Forget of its words waits at the writer gate, nor after", async () => {
  const bot = await newBot("Fixture Door");
  const phrase = "hazel curlew", words = `the ${phrase} boat leaves at six`;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  rmSync(join(server.info.dataDir, "hold-held"), { force: true });
  writeFileSync(join(server.info.dataDir, "hold-now"), "");
  await until("the writer hold is in force", () => existsSync(join(server.info.dataDir, "hold-held")), 10_000);
  const pending = remote("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-unaccepted-forget` });
  const mark = forgotten(); // the server answers the send again while the Forget waits at the gate
  const done = await pending;
  await until("the forget finished", async () => !(await forgetRunning()));
  const after = await afterForget(phrase, mark);
  expect({ ...after, screen: screen() }, "W5f FORGET-AT-THE-DOOR").toEqual({ requests: [], kept: [], engine: false, screen: before });
  // after the row's expect: a retry the door let through starts a turn, and the Forget is then refused (MEMORY_FORGET_TURN_RUNNING)
  expect(done.status, `W5f the Forget itself ${JSON.stringify(done.body)}`).toBe(200);
}, 180_000);

it("CONTROL: with no Forget, the same 503 send is delivered once, by itself", async () => {
  const bot = await newBot("Fixture Control");
  const phrase = "linen marten", words = `bring the ${phrase} map`;
  await page(bot);
  await sendRefused(words);
  refuse = undefined;
  await until("the send was delivered", () => kept(phrase).includes("messages") && engineGot(words), 30_000).catch(() => {}); // the row's expect decides
  await pause(3_000);
  const posts = carried(phrase).filter((request) => request.method === "POST");
  expect({ delivered: kept(phrase).filter((table) => table === "messages").length >= 1, refusedThenDelivered: posts.length, engine: engineGot(words) }, "CONTROL")
    .toEqual({ delivered: true, refusedThenDelivered: 2, engine: true });
}, 120_000);
