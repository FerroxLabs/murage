// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// An open step detail goes when the owner Forgets in another window, on every screen that can open one: the app window, and a browser or
// the phone app paired with the computer (both use the browser door, and so its event stream). The real page store and steps line, on a
// booted server through the real companion door; nothing here hands the page a stamp.
import { act, createElement as h } from "react";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createBrowserHandler, type BrowserDeviceStore } from "../../companion/src/browser.ts";
import { createProxyHandler } from "../../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSse } from "../../server/testing/sse.ts";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";

vi.mock("../lib/updater", () => ({ useUpdaterState: () => ({ status: "idle", version: "fixture" }) }));

type Screen = "app window" | "paired browser";
const transport = globalThis.fetch, realTimeout = globalThis.setTimeout;
const dir = mkdtempSync(join(tmpdir(), "step-doors-")), scriptFile = join(dir, "script.json");
const cli = join(process.cwd(), "server/testing/fake-acp-cli.ts");
let server: VerificationServer, door: Server, doorUrl = "", desktop: Record<string, string>, restore: () => void;
let bot: { id: string; threadId: string };

const owner = async (method: string, path: string, body?: unknown) => {
  const response = await transport(server.info.url + path, { method, headers: { ...desktop, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  if (!response.ok) throw new Error(`set-up: ${method} ${path} ${response.status} ${JSON.stringify(answer).slice(0, 300)}`);
  return answer;
};
const until = async (what: string, check: () => unknown, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error(`${what} did not happen`);
    await act(async () => { await new Promise((resolve) => realTimeout(resolve, 50)); });
  }
};
const throughDoor = (session: string) => ({ cookie: `murage_session=${session}`, origin: doorUrl, "sec-fetch-site": "same-origin" });
const address = (screen: Screen) => (screen === "app window" ? { base: server.info.url, headers: desktop } : { base: doorUrl, headers: throughDoor("own") });

beforeAll(async () => {
  const source = `
    const fs = await import("node:fs"), path = await import("node:path"), os = await import("node:os");
    fs.mkdirSync(path.join(os.homedir(), ".fuigo"), { recursive: true }); fs.writeFileSync(path.join(os.homedir(), ".fuigo", "auth.json"), "{}");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.steps = { driver: "fuigoAgent", config: { cli: ${JSON.stringify(cli)}, fullAuto: false }, environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT_FILE: ${JSON.stringify(scriptFile)} } };
    fs.writeFileSync(file, JSON.stringify(cfg));`;
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: source });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await transport(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret };
  const devices: BrowserDeviceStore = {
    redeem: () => ({ error: "unused" }), openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null,
    sessionDeadline: () => Date.now() + 600_000, issuePushTokens: () => null, pushBinding: () => null, approvalIdentity: () => null, authenticatePush: () => null,
    resolveSession: ((value: string | undefined) => (value === "own" || value === "demo"
      ? { sessionId: `${value}-session`, session: { expiresAt: Date.now() + 600_000 }, device: { id: `${value}-browser`, name: value, cloudDesktopAccess: true, ...(value === "demo" ? { demo: true } : {}) } } : null)) as BrowserDeviceStore["resolveSession"],
  };
  door = createServer(createBrowserHandler({ harnessPort: Number(new URL(server.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN), devices, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) }));
  await new Promise<void>((done) => door.listen(0, "127.0.0.1", done));
  doorUrl = `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
  bot = (await owner("POST", "/api/bots", { name: "Nova", modelSelection: { instanceId: "steps", model: "fake-acp-model" } })).bot;
  await owner("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  await owner("POST", "/api/memory/action", { action: "configure", mode: "active" });
  restore = installDOMHarness();
}, 120_000);
afterAll(async () => { restore?.(); door?.closeAllConnections(); door?.close(); await server?.close(); rmSync(dir, { recursive: true, force: true }); });

/** The page's event stream, read from the address its screen uses. `linkDown`: it fails as a browser's does, and the store reconnects. */
let linkDown = false, lost = false, where: ReturnType<typeof address>;
let resumed: boolean | undefined;
class Events {
  static open: Events[] = [];
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  stopped = new AbortController();
  constructor(url: string) { Events.open.push(this); void this.read(new URL(url, where.base)); }
  async read(url: URL) {
    await Promise.resolve();
    if (linkDown) { if (!this.stopped.signal.aborted) this.onerror?.(); return; }
    if (lost) url.searchParams.delete("since");
    try {
      const response = await transport(url, { signal: this.stopped.signal, headers: where.headers });
      if (!response.ok) throw new Error(`set-up: the stream answered ${response.status}`);
      this.onopen?.();
      const decoder = new TextDecoder(); let held = "";
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        held += decoder.decode(bytes, { stream: true });
        for (let end: number; (end = held.indexOf("\n\n")) >= 0;) {
          const lines = held.slice(0, end).split("\n"); held = held.slice(end + 2);
          const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
          if (!data) continue;
          const frame = JSON.parse(data);
          if (frame.kind === "hello") resumed = frame.resumed === true;
          this.onmessage?.({ data, lastEventId: lines.find((line) => line.startsWith("id: "))?.slice(4) ?? "" });
        }
      }
    } catch { /* closed below */ }
    if (!this.stopped.signal.aborted) this.onerror?.();
  }
  close() { this.stopped.abort(); }
  static drop() { linkDown = true; resumed = undefined; for (const one of Events.open.splice(0)) { one.stopped.abort(); one.onerror?.(); } }
}
afterEach(() => { cleanup(); for (const one of Events.open.splice(0)) one.close(); linkDown = lost = false; resumed = undefined; vi.unstubAllGlobals(); localStorage.clear(); });

const PURPOSE = "Check the harbour drawings", COMMAND = "ls harbour-notes", RESULT = "harbour-result.md";
/** One finished step with something kept behind it, and a memory of the owner's to Forget. */
async function step(command: string | string[] = COMMAND) {
  const at = { at: 0 }, call = { toolCallId: "call-0" };
  writeFileSync(scriptFile, JSON.stringify([
    { ...at, update: { ...call, sessionUpdate: "tool_call", title: "Bash", kind: "execute", status: "pending", rawInput: { command, description: PURPOSE }, _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "Bash" } } } },
    { ...at, update: { ...call, sessionUpdate: "tool_call_update", status: "completed", rawOutput: RESULT } },
    { ...at, result: { stopReason: "end_turn" } },
  ]));
  const kept = async () => ((await owner("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter((row) => row.tool?.kept);
  const before = (await kept()).length;
  await owner("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
  await until("set-up: a kept step", async () => (await kept()).length > before && !(await owner("GET", `/api/bots/${bot.id}`)).bot.busy, 60_000);
  const { record } = await owner("POST", "/api/memory/action", { action: "remember", actionId: `key-${before}-${Date.now()}`, text: `The boat key number ${Date.now()} hangs behind the gate.` });
  return { row: (await kept()).at(-1), forget: () => owner("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id }) };
}
const detail = () => document.querySelector<HTMLElement>('[data-testid="step-detail"]');
const button = (text: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === text);
const press = (node: Element) => act(async () => { (node as HTMLElement).click(); });

async function openDetail(screen: Screen, row: any, commandStart: string) {
  where = address(screen);
  vi.resetModules();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    return url.startsWith("/") ? transport(where.base + url, { ...init, headers: { ...(init?.headers as Record<string, string>), ...where.headers } }) : transport(input, init);
  });
  vi.stubGlobal("EventSource", Events);
  const store = await import("../state/store"), { StepsLine } = await import("./StepsLine"), { heldForgetStamp } = await import("../lib/forget-stamp");
  if (screen === "app window") (await import("../lib/live-events")).setDesktopSurfaceSecretForTest(desktop["x-murage-surface-secret"]!);
  let shown: string | undefined;
  const Page = () => { const { state } = store.useStore(); shown = state.connected ? state.bots.find((one) => one.id === bot.id)?.name : undefined;
    return h(StepsLine, { item: { kind: "steps", id: row.id, at: row.at, messages: [row], complete: true }, threadId: bot.threadId, botName: "Nova", live: false, waiting: false, toolCalls: false }); };
  mount(h(store.StoreProvider, null, h(Page)));
  // the stamp of the page's own first load is in, so nothing but a new one can close the detail
  await until("set-up: the page is connected and holds its stamp", () => shown && resumed !== undefined && heldForgetStamp());
  // the stream moves the page only once its first load is done: from then on it can carry on after a break
  const name = `Nova ${Date.now()}`;
  await owner("PATCH", `/api/bots/${bot.id}`, { name });
  await until("set-up: the stream moves the page", () => shown === name);
  await until("set-up: the steps line", () => document.querySelector("[data-run-toggle]"));
  await expect.poll(() => document.querySelector("[data-run-toggle]")?.getAttribute("aria-label")).toContain(PURPOSE);
  await press(document.querySelector("[data-run-toggle]")!);
  await until("set-up: the detail opens", () => detail()?.textContent?.includes(commandStart));
}
/** The page on that screen with the step's detail open, its Raw and Copy with it. */
async function open(screen: Screen, row: any) {
  await openDetail(screen, row, COMMAND);
  await press(button("Raw")!);
  expect(document.querySelector('[data-testid="step-raw"]')?.textContent, "set-up: Raw").toContain(RESULT);
}
async function gone() {
  const end = Date.now() + 10_000;
  // the words go at once, the sentence comes with the server's answer
  while ((document.body.textContent!.includes(COMMAND) || !detail()?.textContent?.includes("no longer kept")) && Date.now() < end) await act(async () => { await new Promise((resolve) => realTimeout(resolve, 50)); });
  expect(document.body.innerHTML).not.toContain(PURPOSE);
  expect({ words: new RegExp(`${COMMAND}|${RESULT}`).test(document.body.textContent!), raw: Boolean(document.querySelector('[data-testid="step-raw"]')), copy: Boolean(button("Copy")), says: detail()?.textContent?.includes("no longer kept") })
    .toEqual({ words: false, raw: false, copy: false, says: true });
}

it("shows a joined argument list without command Copy", async () => {
  const { row } = await step(["rm", "-r", "build assets"]);
  await openDetail("app window", row, "rm -r build assets");
  expect(button("Copy")).toBeUndefined();
  await press(button("Raw")!);
  expect(button("Copy")).toBeDefined();
}, 120_000);

it.each([8192, 8200])("only a complete heredoc offers Copy (%i bytes)", async bytes => {
  const start = "cat > notes.md <<'END'", end = "\nEND\n";
  const body = start + "\ncafé ";
  const command = body + "".padEnd(bytes - Buffer.byteLength(body + end), "line ") + end;
  const { row } = await step(command);
  await openDetail("app window", row, start);
  if (bytes > 8192) {
    expect(detail()?.textContent).toContain(start + "\n(2 lines not kept)");
    expect(button("Copy")).toBeUndefined();
  } else {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await press(button("Copy")!);
    expect(writeText).toHaveBeenCalledWith(command);
  }
}, 120_000);

const SCREENS: Screen[] = ["app window", "paired browser"];
it.each(SCREENS)("%s: a Forget in another window takes an open detail away", async (screen) => {
  const { row, forget } = await step();
  await open(screen, row);
  await forget();
  await gone();
}, 120_000);

it.each(SCREENS)("%s: a Forget made while its connection was down takes the open detail away when it is back", async (screen) => {
  const { row, forget } = await step();
  await open(screen, row);
  act(() => Events.drop());
  await forget();
  expect(detail()?.textContent, "set-up: nothing told the page yet").toContain(COMMAND);
  linkDown = false;
  await until("set-up: the stream is back", () => resumed !== undefined, 60_000);
  expect(resumed, "set-up: it carries on from where it was").toBe(true);
  await gone();
}, 120_000);

it.each(SCREENS)("%s: the same when the connection was down too long to carry on", async (screen) => {
  const { row, forget } = await step();
  await open(screen, row);
  act(() => Events.drop());
  await forget();
  lost = true; linkDown = false;
  await until("set-up: the stream is back", () => resumed !== undefined, 60_000);
  expect(resumed, "set-up: it starts afresh").toBe(false);
  await gone();
}, 120_000);

it.each(SCREENS)("%s: a Forget that could not even start takes the open detail away too, says that nothing was forgotten, and the page keeps its stamp", async (screen) => {
  const { row, forget } = await step();
  await open(screen, row);
  const { heldForgetStamp } = await import("../lib/forget-stamp"), before = heldForgetStamp();
  const sql = (text: string) => { const db = new DatabaseSync(join(server.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.exec(text); } finally { db.close(); } };
  sql("CREATE TRIGGER w_stamp BEFORE INSERT ON transcript_index_state WHEN NEW.name LIKE 'forget_stamp_1026:%' BEGIN SELECT RAISE(ABORT,'fixture: no stamp'); END");
  try { await expect(forget()).rejects.toThrow("Nothing was forgotten"); } finally { sql("DROP TRIGGER w_stamp"); }
  await gone();
  expect([heldForgetStamp(), (await owner("GET", "/api/forget-stamp")).stamp], "no other stamp was written, and the page still holds the one there is").toEqual([before, before]);
}, 120_000);

it.each(SCREENS)("%s: the same when that happened while its connection was down too long to carry on", async (screen) => {
  const { row, forget } = await step();
  await open(screen, row);
  act(() => Events.drop());
  const sql = (text: string) => { const db = new DatabaseSync(join(server.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.exec(text); } finally { db.close(); } };
  sql("CREATE TRIGGER w_stamp BEFORE INSERT ON transcript_index_state WHEN NEW.name LIKE 'forget_stamp_1026:%' BEGIN SELECT RAISE(ABORT,'fixture: no stamp'); END");
  try { await expect(forget()).rejects.toThrow("Nothing was forgotten"); } finally { sql("DROP TRIGGER w_stamp"); }
  expect(detail()?.textContent, "set-up: nothing told the page yet").toContain(COMMAND);
  lost = true; linkDown = false;
  await until("set-up: the stream is back", () => resumed !== undefined, 60_000);
  expect(resumed, "set-up: it starts afresh").toBe(false);
  await gone();
}, 120_000);

it.each(SCREENS)("%s: a restart of the server without any Forget takes the open detail away", async (screen) => {
  const { row } = await step();
  await open(screen, row);
  const before = await owner("GET", "/api/forget-stamp");
  resumed = undefined;
  await server.restart();
  Object.assign(desktop, { "x-murage-surface-secret": ((await (await transport(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret });
  if (screen === "app window") (await import("../lib/live-events")).setDesktopSurfaceSecretForTest(desktop["x-murage-surface-secret"]!);
  expect(await owner("GET", "/api/forget-stamp"), "set-up: the stamp is the same").toEqual(before);
  await until("set-up: the stream is back", () => resumed === false, 60_000);
  await gone();
}, 120_000);

it("both of the companion's doors stream the stamp and nothing else of a Forget; a demo pairing gets no stamp and no detail", async () => {
  const { row, forget } = await step();
  const path = `/api/threads/${bot.threadId}/steps/${row.id}/detail`;
  const status = async (session: string) => (await transport(doorUrl + path, { headers: throughDoor(session) })).status;
  expect([await status("own"), await status("demo")]).toEqual([200, 404]);
  const deviceDoor = createServer(createProxyHandler({ harnessPort: Number(new URL(server.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN), redeem: () => ({ error: "unused" }), serverName: () => "Fixture", authenticate: (given) => (given === "own" ? { id: "own-phone", cloudDesktopAccess: true } : null) } as Parameters<typeof createProxyHandler>[0]));
  await new Promise<void>((done) => deviceDoor.listen(0, "127.0.0.1", done));
  const deviceUrl = `http://127.0.0.1:${(deviceDoor.address() as AddressInfo).port}`, bearer = { authorization: "Bearer own" };
  expect((await transport(deviceUrl + path, { headers: bearer })).status).toBe(200);
  const names = `/api/threads/${bot.threadId}/step-labels?ids=${row.id}`;
  expect.soft(await (await transport(deviceUrl + names, { headers: bearer })).text()).toContain(PURPOSE);
  expect((await transport(doorUrl + names, { headers: throughDoor("demo") })).status).toBe(404);
  const device = await openSse(`${deviceUrl}/api/events`, bearer);
  const own = await openSse(`${doorUrl}/api/events`, throughDoor("own")), demo = await openSse(`${doorUrl}/api/events`, throughDoor("demo"));
  try {
    await Promise.all([own, demo, device].map((stream) => stream.until((frame) => frame.kind === "hello")));
    await forget();
    await owner("PATCH", `/api/bots/${bot.id}`, { name: `Nova ${Date.now()}` });
    await Promise.all([own, demo, device].map((stream) => stream.until((frame) => frame.kind === "bot")));
    const { stamp } = await owner("GET", "/api/forget-stamp");
    const stamps = (frames: any[]) => frames.filter((frame) => frame.kind === "forget.stamp").map(({ seq: _seq, ...frame }) => frame);
    expect(stamps(demo.frames)).toEqual([]);
    for (const stream of [own, device]) expect(stamps(stream.frames)).toEqual([{ kind: "forget.stamp", stamp }]);
  } finally { own.close(); demo.close(); device.close(); deviceDoor.closeAllConnections(); deviceDoor.close(); }
}, 120_000);
