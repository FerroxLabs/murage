// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.26 H211 (b2) W3b RESTART-SERVER (design _small/DESIGN-H211-AUTORETRY-1026.md rev 5, S1: the Forget stamp is a messages.db row, so a
// server restart does not lose it). Owners: this witness and the fix = q1026-forgetresend, design = q1026-h211-design, merge = q1026-final;
// OPEN NO-OWNER none. Made-up words only. Its own file (r111): after the twelve rows of forget-unaccepted-send-1026 in one process the row
// stopped at its set-up (r110 D2.log:536), so here it is the only row on its own server. Harness: the same page, transport and event stream
// as forget-unaccepted-send-1026.store.server.dom.test.ts (copied, cut to the Composer path this row drives).
// Entry: the real StoreProvider with the real Composer on a booted server; the 503 is the page's transport answering the POST (the server
// never saw it); the Forget is POST /api/memory/action notes-forget; then the server process restarts on the same data folder and a new page
// loads over the same storage. Every request from the moment the Forget ended is counted, past the next due retry.
import { act, createElement as h } from "react";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setDesktopSurfaceSecretForTest } from "@/lib/live-events";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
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
let server: VerificationServer, headers: Record<string, string>, restore: () => void;
type Bot = { id: string; threadId: string };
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
    // Virtual tables are skipped (their words live in their shadow tables); a failed read of any other table throws (Astra rv-8ce9e8a765 NOTE).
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
    if (offline) { await Promise.resolve(); if (!this.controller.signal.aborted) this.onerror?.(); return; }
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
const carried = (phrase: string) => sent.filter((request) => `${request.url} ${request.body}`.includes(phrase));

/** The owner's desktop proof for the running server (read again after the restart). */
async function proveOwner() {
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await transport(`${server.info.url}/api/desktop-secret`)).json()).secret };
  setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
}
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: "process.env.MURAGE_MEMCORE='1'; process.env.FAKE_CLAUDE_INPUT_LOG = process.env.MURAGE_DATA_DIR + '/engine-input.jsonl';",
  });
  await proveOwner();
  // as forget-unaccepted-send-1026: a workspace chief, so the new bot's first send is a chat line (no intake card to answer alongside it)
  const chief = (await remote("POST", "/api/bots", { name: "Fixture Chief" })).body.bot as Bot;
  const lead = await remote("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" });
  expect(lead.status, `set-up: chief ${JSON.stringify(lead.body)}`).toBe(200);
  restore = installDOMHarness();
}, 120_000);
afterAll(async () => { restore?.(); await server?.close(); });
afterEach(() => { killPage(); vi.unstubAllGlobals(); localStorage.clear(); refuse = undefined; offline = false; sent = []; refusedAt = 0; });

/** One page load: a fresh store and Composer for `bot` over the same localStorage. */
async function page(bot: Bot) {
  closeEvents();
  vi.resetModules();
  const track = <T extends (...args: any[]) => any>(real: T) => ((...args: Parameters<T>) => { const id = real(...args); pageTimers.push(id); return id; }) as unknown as T;
  vi.stubGlobal("setTimeout", track(realTimeout));
  vi.stubGlobal("setInterval", track(realInterval));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET", body = typeof init?.body === "string" ? init.body : "";
    // A request made with no link never leaves the page: it fails here and is not counted as sent.
    if (offline) throw new TypeError("fetch failed");
    sent.push({ method, url, body });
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
  const { Composer } = await import("./Composer");
  function Window() {
    const { state } = store.useStore();
    const live = state.bots.find((entry) => entry.id === bot.id);
    return live ? h(Composer, { key: live.threadId, bot: live }) : null;
  }
  const app = mount(h(store.StoreProvider, null, h(Window)));
  await until("the store's stream caught up", () => BrowserEvents.caughtUp);
  await until("the box is shown", () => Boolean(document.querySelector("textarea")));
  return app;
}
const box = () => document.querySelector<HTMLTextAreaElement>("textarea");
async function type(words: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box()!, words);
    box()!.dispatchEvent(new Event("input", { bubbles: true }));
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
async function sendRefused(words: string) {
  refuse = words;
  await type(words);
  press("Enter", box()!);
  await until("the send was answered 503", () => sent.some((request) => request.method === "POST" && request.body.includes(words)));
  await pause(500);
}
/** Right after the Forget: the server answers again, and every request from here on counts (taken before any reconnect or new page). */
function forgotten() { refuse = undefined; return sent.length; }
const engineGot = (words: string) => {
  const log = join(server.info.dataDir, "engine-input.jsonl");
  return existsSync(log) && readFileSync(log, "utf8").includes(words);
};
/** The wait runs past the next due retry: a 503 retries in 1-5 s (busyRetryDelayMs), a network failure backs off up to 60 s
 *  (RETRY_DELAYS_MS, send-delivery.ts:104), so 62 s after the last 503 any retry the page still had was posted (at least 22 s in any case). */
async function afterForget(phrase: string, mark: number) {
  await pause(Math.max(22_000, refusedAt + 62_000 - Date.now()));
  return { requests: carried(phrase).filter((request) => sent.indexOf(request) >= mark).map((request) => `${request.method} ${request.url}`), kept: kept(phrase) };
}


// W3b RESTART-SERVER: exactly one Forget has run in this server process; the process is restarted on the same data folder after it, so
// nothing the server kept in memory crosses it (S1: the stamp is a messages.db row, not a counter in the process).
it("W3b RESTART-SERVER: after one Forget and a server restart, a new page does not post the 503 send again", async () => {
  const bot = await newBot("Fixture Restart Server");
  const phrase = "slate bittern", words = `the ${phrase} gate code is four`;
  const stampRead = await transport(`${server.info.url}/api/forget-stamp`, { headers });
  const stamp = stampRead.status === 404 ? "base-has-no-stamp" : (await stampRead.json()).stamp;
  await page(bot);
  await sendRefused(words);
  const before = screen();
  killPage();
  await forget(phrase);
  const mark = forgotten();
  await server.restart();
  await proveOwner();
  await page(bot);
  const after = await afterForget(phrase, mark);
  const engine = engineGot(words);
  expect.soft({ ...after, screen: screen(), engine }, "W3b RESTART-SERVER").toEqual({ requests: [], kept: [], screen: before, engine: false });
  const wireWords = "the slate bittern wire fixture";
  const stale = await remote("POST", `/api/bots/${bot.id}/messages?autoRetry=${encodeURIComponent(stamp)}`, { threadId: bot.threadId, text: wireWords, sendId: crypto.randomUUID() });
  expect({ status: stale.status, notice: stale.body?.noticeCode, stored: kept(wireWords), engine: engineGot(wireWords) }, "W3b RESTART-SERVER stale request")
    .toEqual({ status: 409, notice: "refused", stored: [], engine: false });
}, 300_000);

// CONTROL-RESTART (Opus r111 Medium M1): the same 503 send and the same server restart with NO Forget: the new page delivers it once, by
// itself (the stamp the first page learned is still the server's after the restart, S1), so W3b's silence is the Forget's doing.
it("CONTROL-RESTART: with no Forget, after a server restart a new page delivers the 503 send once, by itself", async () => {
  const bot = await newBot("Fixture Restart Control");
  const phrase = "pewter godwit", words = `the ${phrase} bus leaves at nine`;
  await page(bot);
  await sendRefused(words);
  killPage();
  const mark = forgotten();
  await server.restart();
  await proveOwner();
  await page(bot);
  await until("the send was delivered and reached the engine", () => kept(phrase).includes("messages") && engineGot(words), 70_000).catch(() => {}); // the row's expect decides
  await pause(3_000);
  const posts = carried(phrase).filter((request) => request.method === "POST" && sent.indexOf(request) >= mark);
  expect({ delivered: kept(phrase).includes("messages"), postsAfterRestart: posts.length, engine: engineGot(words) }, "CONTROL-RESTART")
    .toEqual({ delivered: true, postsAfterRestart: 1, engine: true });
}, 300_000);
