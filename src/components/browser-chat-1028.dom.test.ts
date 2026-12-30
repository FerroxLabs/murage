// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN browser-1028, step 1: the browser card in the chat and the first line of the Browser tab say the same true thing about the chat
// they stand in, and every button they draw acts. Real paths: ChatView's MessagesList, GroupView's Transcript and BrowserPanel, over a
// fetch that answers as the server routes do.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { codedBrowserReason } from "../../shared/browser-choice-eligibility";
import { browserNoteActivityName, type BrowserNote } from "../../shared/browser-note";
import { setDraftSubject } from "@/lib/drafts";
import { STOPPED_MID_DESKTOP_ACTION } from "../../shared/host-stop";
import { BROWSER_CHECKED_REASON, browserUnavailableActivityName } from "../../shared/browser-unavailable";

const fixture = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn(), phone: false }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreIfAny: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state }));
vi.mock("@/lib/phone-client", async original => ({ ...(await original<any>()), isPhoneClient: () => fixture.phone }));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => !fixture.phone }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));
vi.mock("@/hooks/use-warm-intent", () => ({ useWarmIntent: () => {} }));
vi.mock("./DesktopCapabilities", async original => ({ ...(await original<any>()), useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "linux", label: "Desktop" } } }) }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { Composer } = await import("./Composer");
const { MessagesList } = await import("./ChatView");
const { Transcript } = await import("./GroupView");
const { BrowserPanel } = await import("./BrowserPanel");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());

type Task = { bindingId: string; threadId: string; state: string; pausedReason?: string; sites?: Record<string, string>; sitesLowered?: boolean };
let calls: { url: string; method: string; body: any }[] = [], online = true, others: string[] = [], tasks: Task[] = [], readiness = "ready", asked = false, held = false, attach = "", version = ["app_resume_v1"], refuse = false, modeFails = false, n = 0;
const base = { name: "Sable", messages: [], busy: false, modelSelection: { instanceId: "i1" }, selectionRevision: 4, autoApprove: true, fullAccess: true, noLimits: false,
  tasks: [{ threadId: "main", title: "Main chat" }, { threadId: "lyon", title: "Trip to Lyon" }, { threadId: "bank", title: "Bank" }] };
// A new bot id per test: what a window remembers per bot (Open Chrome was pressed) never crosses tests.
const bot = (rest: Record<string, unknown> = {}): any => ({ ...base, id: `b${n}`, threadId: "lyon", browserMode: "chrome-extension", useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: "p1", ...rest });
const direct = (rest: Record<string, unknown> = {}) => bot({ browserMode: "chrome-direct", browserTransport: "direct", browserExtensionProfileId: undefined, ...rest });
const task = (threadId: string, state: string, rest: Partial<Task> = {}): Task => ({ bindingId: `${threadId}-${state}`, threadId, state, ...rest });
const json = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } }));
beforeEach(() => {
  vi.useFakeTimers(); n++; calls = []; online = true; others = []; tasks = []; readiness = "ready"; asked = false; held = false; attach = ""; version = ["app_resume_v1"]; refuse = false; modeFails = false; setDraftSubject("owner"); fixture.phone = false; fixture.dispatch.mockClear(); localStorage.clear();
  fixture.state = { pendingQueued: {}, routines: [], config: { profile: { subject: "owner" }, features: { showToolCalls: false } }, showToolCalls: false, instances: [], bots: [], groups: [], focusMessage: null };
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).endsWith("/messages") ? String(input) : String(input).replace(/\/api\/bots\/b\d+/, "/bot"), method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/start-task")) { if (refuse) return Promise.resolve(new Response(JSON.stringify({ error: "no" }), { status: 409 })); const old = tasks.find(item => item.bindingId === body.bindingId)!; if (old.threadId !== body.threadId) return json({}); if (tasks.filter(item => item.threadId === old.threadId).at(-1) !== old) return Promise.resolve(new Response(JSON.stringify({ error: "This task is no longer the newest one.", code: "not_newest" }), { status: 409 })); tasks.push(task(old.threadId, "active", { bindingId: "fresh" })); return json({ started: true }); }
    if (url === "/bot/browser-extension/mode") return modeFails ? Promise.resolve(new Response(JSON.stringify({ error: "no" }), { status: 500 })) : json({ mode: "task", checkerAvailable: true });
    if (url.startsWith("/bot/browser-extension")) {
      if (body?.action === "stop" || body?.action === "pause" || body?.action === "resume") tasks = tasks.map(item => item.bindingId === body.bindingId ? { ...item, state: { stop: "stopped", pause: "paused", resume: "active" }[body.action as "stop"]! } : item);
      return json({ profiles: [...others, ...(online ? ["p1"] : [])].map(profileId => ({ profileId, browser: "chromium", capabilities: version })), bindings: tasks.map(item => ({ profileId: "p1", clientId: "owner", generation: 7, sites: {}, ...item, ...(online || item.state === "stopped" ? {} : { state: "offline" }) })), canResumeHere: true, startTaskRoute: "/api/bots/b1/browser-extension/start-task", helper: { running: true }, storeUrl: null, extensionBuild: "release" });
    }
    if (url === "/bot/browser-choice/open-chrome") return json(method === "GET" ? { readiness, myChrome: true, ...(asked ? { asked: true } : {}), ...(held ? { held: true } : {}) } : { opened: true });
    if (url.startsWith("/bot/browser")) return json({ generation: 1, held, connected: readiness === "ready" && !attach, ...(attach ? { problem: attach } : {}), protectedDocument: false, url: "", selectionRevision: 4, sessionKey: "s1" });
    return json({});
  }) as typeof fetch);
});
afterEach(() => { cleanup(); setDraftSubject(); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const settle = async (ms = 100) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const said = (id: string, role: "user" | "bot", text: string): any => ({ id, role, kind: "text", text, at: 1 });
const card = (id: string, code: string): any => ({ id, role: "bot", kind: "activity", at: 2, tool: { name: browserUnavailableActivityName(codedBrowserReason(code, "raw", 0)), ok: true } });
const step = (id: string, ok: boolean): any => ({ id, role: "bot", kind: "activity", at: 3, tool: { name: "mcp__browser__agent_browser_open", ok } });
const ask = said("ask", "user", "Check my open orders"), answer = said("answer", "bot", "I had no browser at that moment.");
const onRegenerate = vi.fn();
const props = (owner: any, messages: any[], rest: Record<string, unknown> = {}): any => ({ bot: owner, messages, transcript: messages, editingId: null, editDrafts: {}, lastBotTextId: undefined, canRetryLast: !owner.busy, engine: undefined, onRegenerate,
    onStartEdit: vi.fn(), onCancelEdit: vi.fn(), onSubmitEdit: vi.fn(), onDraftEdit: vi.fn(), onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false, ...rest });
const conversation = (owner: any, messages: any[], rest = {}) => h("div", null,
  h(MessagesList, props(owner, messages, rest)), h(Composer, { bot: { ...owner, messages } }));
const room = (owner: any, code: string, busy = false, first = false, rest = {}) => {
  const members = [bot({ id: "other" }), owner];
  if (first) members.reverse();
  fixture.state.bots = members;
  const messages = [ask, { ...card("c", code), from: { botId: owner.id, name: owner.name } }];
  const group = { id: `room${n}`, name: "Team", threadId: "lyon", messages, memberIds: members.map(b => b.id), tasks: [], busyBotId: busy ? "other" : undefined, ...rest } as any;
  fixture.state.groups = [group];
  cleanup(); mount(h("div", null, h(Transcript, { group, members, messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any), h(Composer, { group, members })));
};
let view: ReturnType<typeof mount>;
const chat = async (owner: any, messages: any[], rest: Record<string, unknown> = {}) => {
  onRegenerate.mockClear(); cleanup(); fixture.state.bots = [owner];
  view = mount(conversation(owner, messages, rest));
  await settle();
};
const rerender = async (owner: any, messages: any[]) => { fixture.state.bots = [owner]; await act(async () => { view.rerender(conversation(owner, messages)); }); await settle(); };
const tab = async (owner: any) => { cleanup(); fixture.state.bots = [owner]; mount(h(BrowserPanel, { bot: owner } as never)); await settle(); };
const cards = () => [...document.querySelectorAll<HTMLElement>('[data-testid="browser-unavailable-row"]')];
const line = () => { const found = document.querySelector<HTMLElement>("[data-chat-line]"); expect(found, "the tab's first line").toBeTruthy(); return found; };
const buttons = (root?: Element | null) => [...(root?.querySelectorAll("button") ?? [])].map(item => item.textContent?.trim());
const press = async (root: Element | null | undefined, label: string) => { const found = [...(root?.querySelectorAll("button") ?? [])].find(item => item.textContent?.trim() === label); expect(found, `the button ${label}`).toBeTruthy(); await act(async () => { found!.click(); }); await settle(); };
/** The messages that left this window, and any the app would keep and send later. */
const kept = (): any[] => fixture.dispatch.mock.calls.map(call => call[0]).filter(action => /^send(Group)?$/.test(action.type));
const sent = (): any[] => [...calls.filter(call => call.method === "POST" && call.url.endsWith("/messages")).map(call => ({ url: call.url, ...call.body })), ...kept()];
const sends = () => sent().map(({ sendId: _id, onError, onReceipt, ...rest }) => rest);
const directSend = () => ({ type: "send", botId: `b${n}`, threadId: "lyon", text: "Continue", keep: { draftId: `bot:b${n}:lyon`, text: "Continue" } });
const posts = () => calls.filter(call => call.method !== "GET").map(call => [call.url, call.body]);

describe("the card in the chat", () => {
  it("1 Chrome does not answer: the button opens it, then the same card says connected and Continue goes on with one ordinary message", async () => {
    online = false; await chat(bot(), [ask, card("c", "host_offline"), answer]);
    expect(cards()[0]!.textContent).toContain("I need your Chrome for this and can't reach it. It may be closed.");
    await press(cards()[0], "Open Chrome");
    expect(posts()).toEqual([["/bot/browser-choice/open-chrome", {}]]);
    expect(buttons(cards()[0]), "opening Chrome alone claims nothing").toEqual(["Open Chrome"]);
    online = true; await settle(2600);
    expect(cards()[0]!.textContent).toContain("I'm connected to your Chrome.");
    await press(cards()[0], "Continue");
    expect(sends()).toEqual([directSend()]); expect(onRegenerate, "the last message is not run again").not.toHaveBeenCalled();
  });
  it.each([[["x9"], "I need your Chrome for this. It is open, but you haven't told Murage yet which Chrome is mine.", "Choose it"], [[], "I need your Chrome for this, and the Murage extension isn't connected there yet.", "Set it up"]] as const)("1 to 2: an opened Chrome that stays offline never leaves the owner on Open Chrome (%j online)", async (seen, text, label) => {
    online = false; others = [...seen]; await chat(bot(), [ask, card("c", "host_offline")]);
    await press(cards()[0], "Open Chrome"); await settle(18_000);
    expect(cards()[0]!.textContent).toContain(text);
    await press(cards()[0], label);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
  });
  it("on a Cloud home nothing can open the owner's Chrome, so the card and the tab offer choosing or setting up, never Open Chrome", async () => {
    const meta = document.createElement("meta"); meta.name = "murage-home-id"; meta.content = "home1"; document.head.append(meta);
    try {
      online = false; await chat(bot(), [ask, card("c", "host_offline")]);
      expect(buttons(cards()[0])).toEqual(["Set it up"]);
      await tab(bot()); expect(buttons(document.body)).not.toContain("Open Chrome"); expect(buttons(document.body)).toContain("Install extension");
    } finally { meta.remove(); }
  });
  it("1d My Chrome (direct): closed, then waiting for Allow, then ready; connected only at ready", async () => {
    readiness = "chrome_closed"; await chat(direct(), [ask, card("c", "chrome_closed")]);
    expect(cards()[0]!.textContent).toContain("I need your Chrome for this and it is closed.");
    await press(cards()[0], "Open Chrome");
    readiness = "allow_not_given"; await settle(2600);
    expect(cards()[0]!.textContent, "Chrome has not been asked").toBe("Chrome hasn't let me in yet. Press Connect, then click Allow in Chrome.Connect");
    asked = true; await settle(2600);
    expect(cards()[0]!.textContent).toContain("Chrome is waiting for your permission. Click Allow in Chrome."); expect(cards()[0]!.textContent).not.toContain("connected");
    expect(buttons(cards()[0])).toEqual(["Connect"]);
    readiness = "ready"; await settle(2600);
    expect(cards()[0]!.textContent).toContain("I'm connected to your Chrome.");
  });
  it("1d Chrome runs without its switch: the card says what to do, without the technical term, here and in the tab", async () => {
    readiness = "debugging_off"; await chat(direct(), [ask, card("c", "debugging_off")]);
    expect(cards()[0]!.textContent).toBe("Chrome hasn't let me in yet. Press Connect, turn on the switch on the page that opens, then click Allow in Chrome.Connect");
    await tab(direct()); expect(line()!.textContent).toBe("Sable uses your Chrome, directly: Chrome hasn't let Murage in yet. Press Connect, turn on the switch on the page that opens, then click Allow in Chrome. Its tabs there are shared by all of Sable's chats.Connect");
    for (const code of ["debugging_off", "chrome_status_unknown"]) { await chat(direct({ chrome: "off" }), [ask, card("c", code)]); expect(document.body.textContent).not.toMatch(/debugging/i); }
  });
  it("1d the line Murage writes once Chrome let the bot in is the same card on My Chrome (direct), and today's line elsewhere", async () => {
    const checked = { ...card("c", "x"), tool: { name: browserUnavailableActivityName(BROWSER_CHECKED_REASON), ok: true } };
    await chat(direct(), [ask, checked, answer]); expect(buttons(cards()[0])).toEqual(["Continue"]);
    await press(cards()[0], "Continue"); expect(sends()).toEqual([directSend()]);
    await chat(bot({ browserMode: "builtin", useMyChrome: false }), [ask, checked]); expect(cards()[0]!.textContent).toContain("The browser check finished");
  });
  it("4 Start again starts the chat the card stands in, not the bot's selected chat", async () => {
    tasks = [task("lyon", "stopped"), task("main", "stopped")];
    // The card's own chat is Lyon; the bot's selected chat is the main one (a room or another window shows such a card).
    room(bot({ threadId: "main", name: "Vale" }), "stopped"); await settle();
    expect(cards()[0]!.textContent).toContain("My browser work in this chat is stopped.");
    await press(cards()[0], "Start again");
    expect(posts()).toEqual([["/bot/browser-extension/start-task", { bindingId: "lyon-stopped", threadId: "lyon" }]]);
    expect(cards()[0]!.textContent, "in a room too").toBe("I'm connected to your Chrome.Continue");
  });
  it("4 a Chrome that is online while this chat is stopped is never connected, whatever another chat does", async () => {
    tasks = [task("bank", "active"), task("lyon", "stopped")]; await chat(bot(), [ask, card("c", "host_offline")]);
    expect(cards()[0]!.textContent).toBe("My browser work in this chat is stopped.Start again");
  });
  it("5 paused: Resume where Murage can, else the side panel is named and no button is drawn", async () => {
    tasks = [task("lyon", "paused", { pausedReason: "connection_lost" })]; await chat(bot(), [ask, card("c", "connection_lost")]);
    expect(cards()[0]!.textContent).toContain("I'm paused in your Chrome. Chrome or Murage closed during my last step. It may not have finished: check the page.");
    await press(cards()[0], "Resume");
    expect(posts()).toEqual([["/bot/browser-extension", { action: "resume", bindingId: "lyon-paused", generation: 7 }]]);
    version = []; tasks = [task("lyon", "paused")]; await chat(bot(), [ask, card("c", "paused")]);
    expect(cards()[0]!.textContent).toBe("I'm paused in your Chrome. Press Resume in the Murage side panel in Chrome."); expect(buttons(cards()[0])).toEqual([]);
  });
  it("6 a choice that waits: the label says what the press stops", async () => {
    await chat(bot({ browserMode: "builtin", useMyChrome: false, busy: true, pendingBrowserChoice: { mode: "chrome-extension" } }), [ask, card("c", "switch_running")]);
    expect(cards()[0]!.textContent).toContain("I switch to your Chrome when this reply ends.");
    await press(cards()[0], "Switch now (stops all of Sable's running replies)");
    expect(posts()).toEqual([["/bot/browser-choice/switch-now", { baseRevision: 4 }]]);
  });
  it("6 while the card says it, the tab says nothing a second time; without a card the tab has the one button, in the same words", async () => {
    const label = "Switch now (stops all of Sable's running replies)", rows = [ask, card("c", "switch_running")];
    for (const to of ["chrome-extension", "builtin"]) {
      const owner = (messages: any[]) => ({ ...(to === "builtin" ? bot() : bot({ browserMode: "builtin", useMyChrome: false })), busy: true, pendingBrowserChoice: { mode: to }, messages });
      const shown = () => buttons(document.body).filter(text => /^Switch now/.test(text ?? ""));
      let mine = owner(rows); cleanup(); fixture.state.bots = [mine]; mount(h("div", null, h(BrowserPanel, { bot: mine } as never), h(MessagesList, props(mine, rows)))); await settle();
      expect(buttons(cards()[0])).toEqual([label]); expect(shown(), `to ${to}, with a card`).toEqual([label]); expect(document.querySelector("[data-switch-row]")).toBeNull();
      mine = owner([ask]); await tab(mine); expect(shown(), `to ${to}, no card`).toEqual([label]);
    }
  });
  it("a line from Murage about a step stands in the chat and in a room, also with Tool calls off", async () => {
    const line = (note: BrowserNote): any => ({ id: `n${note.kind}`, role: "bot", kind: "activity", at: 3, murageLine: true, tool: { name: browserNoteActivityName(note), ok: true } });
    const notes = () => [...document.querySelectorAll("[data-browser-note]")].map(item => item.textContent);
    await chat(bot(), [ask, line({ kind: "screen" }), line({ kind: "upload", site: "shop.example", asked: ["a.pdf"], held: ["a.pdf"] }), answer]);
    expect(notes()).toEqual([expect.stringContaining("so I'm using your screen for this page"), "Attached to shop.example: a.pdf"]);
    const { murageLine: _, ...forged } = line({ kind: "upload", site: "shop.example", asked: ["a.pdf"], held: ["a.pdf"] });
    await chat(bot(), [ask, forged]); expect(notes(), "a command that is named like it is not Murage's line").toEqual([]);
    const row = { ...line({ kind: "upload", asked: ["b.pdf"], held: [], code: "outside" }), from: { botId: `b${n}`, name: "Sable" } };
    cleanup(); mount(h(Transcript, { group: { id: "room", threadId: "lyon" }, members: fixture.state.bots, messages: [ask, row], transcript: [ask, row], onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any)); await settle();
    expect(notes()).toEqual(["Not attached: b.pdf is outside the folders Sable may use."]);
  });
  it("the owner's Off for their browser: the bot uses its own, so nothing says connected and the card has no button", async () => {
    for (const owner of [bot({ chrome: "off" }), direct({ chrome: "off" })]) {
      await chat(owner, [ask, card("c", "host_offline")]); expect(cards()[0]!.textContent).not.toContain("I'm connected"); expect(buttons(cards()[0])).toEqual([]);
      await tab(owner); expect(line()!.textContent).toContain("Sable uses its own browser. Nothing of yours is connected.");
    }
  });
  it("a step handed to the owner is named by its own button, whatever the card was written for", async () => {
    tasks = [task("lyon", "paused", { pausedReason: "handoff" })]; await chat(bot(), [ask, card("c", "host_offline")]);
    expect(cards()[0]!.textContent).toBe("This step needs you.Continue in Chrome");
    await press(cards()[0], "Continue in Chrome"); expect(posts(), "it goes to Chrome, where the owner continues").toEqual([["/bot/browser-choice/open-chrome", {}]]); expect(fixture.dispatch).not.toHaveBeenCalled();
    fixture.phone = true; await chat(bot(), [ask, card("c", "host_offline")]); expect(buttons(cards()[0])).toEqual([]); expect(cards()[0]!.textContent).toBe("This step needs you. The button is in this chat on your computer.");
  });
  it("an Open Chrome press of long ago is forgotten: a Chrome closed again is opened again, not installed", async () => {
    online = false; await chat(bot(), [ask, card("c", "host_offline")]); await press(cards()[0], "Open Chrome");
    await settle(18_000); expect(buttons(cards()[0])).toEqual(["Set it up"]);
    await settle(300_000); expect(buttons(cards()[0])).toEqual(["Open Chrome"]);
  });
  it("Continue disables the card after one press", async () => {
    await chat(bot(), [ask, card("c", "host_offline")]);
    const button = () => cards()[0]!.querySelector("button")!;
    await act(async () => { button().click(); button().click(); });
    await settle(12_000);
    expect([button()?.disabled, sends()]).toEqual([true, [directSend()]]);
    expect(kept()[0]).toMatchObject({ sendId: expect.stringMatching(/^[\w-]{16,80}$/) });
  });
  it("Continue after Stop is a new owner message", async () => {
    const stop = { id: "stop", role: "bot", kind: "activity", at: 4, tool: { name: "Stopped by you", ok: true } }; await chat(bot(), [ask, card("c", "host_offline"), stop]);
    await press(cards()[0], "Continue"); expect(sends()).toEqual([directSend()]);
  });
  it("Continue follows another Chrome chosen since the card without binding the send to either profile", async () => {
    others = ["p2"];
    const rows = [ask, card("c", "host_offline")];
    await chat(bot(), rows);
    expect(buttons(cards()[0])).toEqual(["Continue"]);
    await rerender(bot({ browserExtensionProfileId: "p2" }), rows);
    await press(cards()[0], "Continue"); expect(sends()).toEqual([directSend()]);
  });
  it.each([false, true])("Continue pins the card member even with identical names (busy=%s)", async busy => {
    for (const first of [true, false]) {
      const owner = bot({ threadId: "main" });
      room(owner, "host_offline", busy, first); await settle();
      if (busy) {
        expect(buttons(cards()[0]), "another speaker holds this thread").toEqual([]);
        room(owner, "host_offline", false, first); await settle();
      }
      await press(cards()[0], "Continue");
      expect(sends()).toEqual([{ type: "sendGroup", groupId: `room${n}`, threadId: "lyon", mode: "chat", text: "Continue", responderId: owner.id,
        keep: { draftId: `group:room${n}:lyon`, text: "Continue", responderId: owner.id } }]);
      fixture.dispatch.mockClear();
    }
  });
  it("independent windows derive the same send id from the live card, never from a later answer", async () => {
    const ids = [];
    for (const id of ["first", "first", "next"]) {
      // Separate device stores cannot see each other's draft or receipt.
      localStorage.clear(); n++;
      await chat(bot(), [ask, card(id, "host_offline"), answer]);
      await press(cards()[0], "Continue");
      ids.push(kept().at(-1).sendId);
    }
    expect(ids).toEqual(["browser-continue-first", "browser-continue-first", "browser-continue-next"]);
  });
  it("Continue requires a writable message box", async () => {
    const rows = [ask, card("c", "host_offline")];
    await chat(bot({ awaitingThreadSnapshot: true }), rows);
    expect(buttons(cards()[0])).toEqual([]);
    await chat(bot(), [...rows, { id: "a", role: "bot", kind: "options", at: 4, card: { requestId: "approval", tool: "edit", subtitle: "Edit?" } }]);
    expect(buttons(cards()[0])).toEqual([]);
    cleanup(); mount(h(MessagesList, props(bot(), rows))); await settle();
    expect(buttons(cards()[0])).toEqual([]);
  });
  it("a card and the Browser tab of one bot ask the server once per round", async () => {
    const owner = bot(); await tab(owner); const reads = async () => { calls = []; await settle(5200); return calls.filter(call => call.url === "/bot/browser-extension").length; };
    const alone = await reads(); expect(alone).toBeGreaterThan(0);
    const row = { ...card("c", "host_offline"), from: { botId: owner.id, name: "Sable" } }, room = { group: { id: "room", threadId: "lyon", memberIds: [owner.id] }, members: [owner], messages: [ask, row], transcript: [ask, row], onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any;
    cleanup(); mount(h("div", null, h(BrowserPanel, { bot: owner } as never), h(Transcript, room))); await settle();
    expect(cards()).toHaveLength(1); expect(await reads()).toBe(alone);
  });
  it("7 a full task list keeps today's sentence until this chat has a live task", async () => {
    await chat(bot(), [ask, card("c", "binding_capacity")]);
    expect(cards()[0]!.textContent).toContain("Murage for Chrome is holding as many tasks as it can.");
    tasks = [task("lyon", "active")]; await settle(2600); expect(cards()[0]!.textContent).toContain("I'm connected to your Chrome.");
  });
  it("stays live under the bot's answer until the owner's next request; a card with a later request is history without a button", async () => {
    tasks = [task("lyon", "stopped")];
    await chat(bot(), [ask, card("old", "stopped"), answer, said("next", "user", "And the hotel?"), card("new", "stopped"), answer]);
    expect(cards().map(item => [item.textContent, item.parentElement?.getAttribute("data-browser-card")])).toEqual([["My browser work in this chat is stopped.", "history"], ["My browser work in this chat is stopped.Start again", "stopped"]]);
    await chat(bot(), [ask, card("old", "stopped"), said("next", "user", "Never mind")]); expect(buttons(cards()[0])).toEqual([]);
  });
  it.each([false, true])("Continue waits for the turn to end without a successful browser step (phone=%s)", async phone => {
    fixture.phone = phone;
    const rows = [ask, card("c", "host_offline"), step("failed", false)];
    await chat(bot({ busy: true }), rows);
    expect(cards()[0]!.textContent).toBe("I'm connected to your Chrome.");
    expect(buttons(cards()[0])).toEqual([]);
    await rerender(bot(), rows);
    expect(buttons(cards()[0]), "ended, the step was refused").toEqual(["Continue"]);
    await press(cards()[0], "Continue"); expect(sends()).toEqual([directSend()]); n++;
    await chat(bot(), [...rows, step("worked", true), answer]); expect(cards()[0]!.textContent, "the work was done").toBe("I'm connected to your Chrome.");
    await chat(bot(), rows, { canRetryLast: false }); expect(buttons(cards()[0]), "also for a message that came from the phone").toEqual(["Continue"]);
  });
  it("Continue follows the viewed task through Allow and a restart, ignoring another chat", async () => {
    const rows = [ask, card("c", "allow_not_given")];
    readiness = "allow_not_given";
    await chat(direct({ tasks: [{ threadId: "lyon", busy: true }] }), rows);
    await press(cards()[0], "Connect");
    readiness = "ready"; await settle(2600);
    expect(buttons(cards()[0])).toEqual([]);
    await chat(direct({ busy: true, tasks: [{ threadId: "lyon", busy: false }, { threadId: "main", busy: true }] }), rows);
    await press(cards()[0], "Continue"); expect(sends()).toEqual([directSend()]);
  });
  it("Continue waits through a room handoff but ignores work outside this room thread", async () => {
    const owner = bot({ threadId: "main", busy: true });
    const working = { botId: null, startedAt: null };
    room(owner, "host_offline", false, false, { working: true, workingThreads: { lyon: working } }); await settle();
    expect(buttons(cards()[0])).toEqual([]);
    room(owner, "host_offline", false, false, { working: true, workingThreads: { main: working } }); await settle();
    await press(cards()[0], "Continue"); expect(kept()[0]).toMatchObject({ responderId: owner.id });
  });
  it.each(["chat", "room"])("Continue waits for the queue in this %s and checks again at the press", async where => {
    fixture.phone = true;
    const open = async () => {
      if (where === "chat") await chat(bot(), [ask, card("c", "host_offline")]);
      else { room(bot(), "host_offline"); await settle(); }
    };
    const pending = [{ queueId: "waiting", text: "Next" }];
    fixture.state.pendingQueued = { main: pending };
    await open();
    fixture.state = where === "chat" ? { ...fixture.state, bots: [bot({ busy: true })] }
      : { ...fixture.state, groups: [{ ...fixture.state.groups[0], busyBotId: bot().id }] };
    await press(cards()[0], "Continue");
    expect.soft(sends(), "turn began before the screen caught up").toEqual([]);
    fixture.dispatch.mockClear();
    fixture.state.pendingQueued = { lyon: pending };
    await open();
    expect(cards()[0]!.textContent).toBe("I'm connected to your Chrome.");
    expect(buttons(cards()[0])).toEqual([]);
    fixture.state.pendingQueued = {};
    await open();
    await press(cards()[0], "Continue"); expect(sends()).toHaveLength(1);
  });
  it("a press cancelled by a racing turn can still continue the idle chat", async () => {
    const rows = [ask, card("c", "host_offline")];
    await chat(bot(), rows); await press(cards()[0], "Continue");
    await rerender(bot({ busy: true }), rows);
    expect(kept()).toHaveLength(1);
    await act(async () => kept()[0].onReceipt?.({ cancelled: true }));
    await rerender(bot(), rows);
    expect(cards()[0]!.querySelector("button")?.disabled).toBe(false);
    await press(cards()[0], "Continue");
    expect(kept().map(action => action.sendId)).toEqual(["browser-continue-c", "browser-continue-c"]);
  });
  it("on the phone the same card, live: the computer's presses are named, Continue is there", async () => {
    fixture.phone = true; tasks = [task("lyon", "stopped")];
    await chat(bot(), [ask, card("c", "stopped"), answer]);
    expect(cards()[0]!.textContent).toBe("My browser work in this chat is stopped. The button is in this chat on your computer.");
    tasks.push(task("lyon", "active")); await settle(10_100);
    expect(cards()[0]!.textContent).toBe("I'm connected to your Chrome. Tap Continue.Continue");
    await press(cards()[0], "Continue"); expect(sends()).toHaveLength(1);
  });
});

describe("nothing goes on by itself: the owner presses Continue", () => {
  const nothingSent = async (why: string) => { await settle(9000); expect(sends(), why).toEqual([]); };
  const note = (id: string, name: string): any => ({ id, role: "bot", kind: "activity", at: 4, tool: { name, ok: true } });
  it("Start again, Resume, Open Chrome, Set it up and Connect make the browser ready and send nothing; Continue is there", async () => {
    tasks = [task("lyon", "stopped")]; await chat(bot(), [ask, card(`c${n}`, "stopped"), answer]);
    await press(cards()[0], "Start again"); await nothingSent("Start again"); expect(buttons(cards()[0])).toEqual(["Continue"]);
    n++; tasks = [task("lyon", "paused")]; await chat(bot(), [ask, card(`d${n}`, "paused"), answer]);
    await press(cards()[0], "Resume"); await nothingSent("Resume"); expect(buttons(cards()[0])).toEqual(["Continue"]);
    n++; tasks = []; online = false; await chat(bot(), [ask, card(`e${n}`, "host_offline"), answer]);
    await press(cards()[0], "Open Chrome"); online = true; await nothingSent("Open Chrome"); expect(buttons(cards()[0])).toEqual(["Continue"]);
    n++; online = false; const setup = [ask, card(`f${n}`, "browser_extension_setup_required"), answer]; await chat(bot({ browserExtensionProfileId: undefined }), setup);
    await press(cards()[0], "Set it up"); online = true; await rerender(bot(), setup); await nothingSent("Set it up"); expect(buttons(cards()[0])).toEqual(["Continue"]);
    n++; readiness = "allow_not_given"; await chat(direct(), [ask, card(`g${n}`, "allow_not_given"), answer]);
    await press(cards()[0], "Connect"); readiness = "ready"; await nothingSent("Connect"); expect(buttons(cards()[0])).toEqual(["Continue"]);
  });
  it("a Stop during a screen action: nothing is sent", async () => {
    const rows = [ask, card(`c${n}`, "host_offline"), step("screen", true)]; rows[2].tool.name = "mcp__computer__click"; online = false; await chat(bot({ busy: true }), rows);
    await press(cards()[0], "Open Chrome"); await rerender(bot({ busy: false }), [...rows, note("stop", STOPPED_MID_DESKTOP_ACTION)]);
    online = true; await nothingSent("after the Stop"); expect(buttons(cards()[0])).toEqual(["Continue"]);
  });
  it("a Stop in the browser with the reply ending before the next poll: nothing is sent", async () => {
    tasks = [task("lyon", "stopped")]; const rows = [ask, card(`c${n}`, "stopped")]; await chat(bot({ busy: true }), rows);
    await press(cards()[0], "Start again"); await settle(2600); expect(sends(), "setup: the reply runs").toEqual([]);
    tasks = tasks.map(item => ({ ...item, state: "stopped" })); await rerender(bot({ busy: false }), [...rows, answer]);
    expect(sends(), "before the poll has seen the Stop").toEqual([]); await nothingSent("after the Stop");
  });
  it("Connect, then Allow, then the single step done: nothing is sent", async () => {
    // The step began before the card and its row is patched when Chrome let it in, so nothing stands after the card.
    const rows = (ok?: boolean) => [ask, { ...step("only", true), tool: { name: "mcp__browser__agent_browser_open", ...(ok ? { ok } : {}) } }, card(`c${n}`, "allow_not_given")];
    readiness = "allow_not_given"; await chat(direct({ busy: true }), rows()); await press(cards()[0], "Connect");
    readiness = "ready"; await rerender(direct({ busy: false }), [...rows(true), answer]); await nothingSent("the task is done");
  });
  it("the screen did the step instead: nothing is sent", async () => {
    const rows = [ask, card(`c${n}`, "host_offline")]; online = false; await chat(bot({ busy: true }), rows); await press(cards()[0], "Open Chrome");
    const screen = { ...step("screen", true), tool: { name: "mcp__computer__click", ok: true } };
    online = true; await rerender(bot({ busy: false }), [...rows, screen, answer]); await nothingSent("the task is done");
  });
});

describe("a press acts on what the owner saw", () => {
  const start = () => posts().filter(([url]) => String(url).endsWith("/start-task")).map(([, body]) => body);
  it.each(["card", "tab"])("Start again on a task that was replaced and stopped since sends the task it was drawn for, and nothing starts (%s)", async where => {
    tasks = [task("lyon", "stopped", { bindingId: "A" })];
    if (where === "card") await chat(bot(), [ask, card("c", "stopped")]); else await tab(bot());
    tasks = [task("lyon", "stopped", { bindingId: "A" }), task("lyon", "stopped", { bindingId: "B" })];
    await press(where === "card" ? cards()[0] : line(), "Start again");
    expect(start()).toEqual([{ bindingId: "A", threadId: "lyon" }]); expect(tasks.map(item => item.state)).toEqual(["stopped", "stopped"]);
    expect(document.body.textContent, "the refusal is said").toContain("This task is no longer the newest one.");
  });
});

describe("the Browser tab", () => {
  it("says for the open chat, by name, what the card says, and lists other chats only while they are live", async () => {
    tasks = [task("bank", "stopped"), task("main", "paused"), task("lyon", "active")]; await tab(bot());
    expect(line()!.textContent).toBe("Sable uses your Chrome. Trip to Lyon: ready.PauseStop");
    expect(document.querySelector("[data-other-chats]")!.textContent).toBe("Sable in other chatsMain chat: pausedResumeStop");
    await press(line(), "Stop");
    expect(posts()).toEqual([["/bot/browser-extension", { action: "stop", bindingId: "lyon-active" }]]);
    expect(line()!.textContent).toBe("Sable uses your Chrome. Trip to Lyon: stopped.Start again");
    await press(line(), "Start again");
    expect(posts().at(-1)).toEqual(["/bot/browser-extension/start-task", { bindingId: "lyon-active", threadId: "lyon" }]);
    expect(line()!.textContent).toBe("Sable uses your Chrome. Trip to Lyon: ready.PauseStop");
  });
  it.each([["ready", [task("lyon", "active")]], ["stopped", [task("lyon", "stopped")]], ["paused", [task("lyon", "paused")]], ["handoff", [task("lyon", "paused", { pausedReason: "handoff" })]], ["offline", [task("lyon", "active")]]] as const)("prints the same state as the card (%s) and draws no button that cannot act", async (kind, mine) => {
    tasks = [...mine]; online = kind !== "offline"; await tab(bot());
    expect(line()!.getAttribute("data-chat-line")).toBe(kind);
    const dead = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(item => item.disabled).map(item => item.textContent);
    expect(dead).toEqual([]); expect(document.body.textContent).not.toContain("by you");
    await chat(bot(), [ask, card("c", "host_offline")]); expect(document.querySelector("[data-browser-card]")!.getAttribute("data-browser-card")).toBe(kind);
  });
  it("names the side panel instead of a Resume that Murage cannot carry out, for this chat and the others", async () => {
    version = []; tasks = [task("lyon", "paused"), task("main", "paused")]; await tab(bot());
    expect(line()!.textContent).toBe("Sable uses your Chrome. Trip to Lyon: paused. Press Resume in the Murage side panel in Chrome.Stop");
    expect(buttons(document.querySelector("[data-other-chats]"))).toEqual(["Stop"]);
  });
  it("scrolls as one, so a short window squeezes no part away: the line, the choices and the settings share one scroller", async () => {
    tasks = [task("lyon", "active")]; await tab(bot());
    const all = document.querySelector("[data-browser-tab]")!;
    expect([...all.classList]).toEqual(expect.arrayContaining(["overflow-y-auto", "*:shrink-0"]));
    for (const part of ["[data-browser-chats]", "[data-browses-with]", 'section[aria-label="Sable\'s browser connection"]']) expect(document.querySelector(part)?.parentElement, part).toBe(all);
  });
  // r940: under the choices stands one closed row; what was open there is inside it, in this order.
  const more = () => document.querySelector<HTMLButtonElement>('[data-action="more"]'), inside = () => document.querySelector<HTMLElement>("[data-more]")!;
  it("R940 the settings wait behind one closed More, in order, with nothing open below it", async () => {
    tasks = [task("lyon", "active", { sites: { "https://shop.example": "ask" } })]; await tab(bot());
    const section = document.querySelector('section[aria-label="Sable\'s browser connection"]')!;
    expect(more()!.getAttribute("aria-expanded")).toBe("false"); expect(inside().hidden).toBe(true); expect([...section.children]).toEqual([more(), inside()]);
    await press(section, "More"); expect(more()!.getAttribute("aria-expanded")).toBe("true"); expect(inside().hidden).toBe(false);
    const text = inside().textContent!, at = ["Connected. Sable asks once per task.", "Change", "Share a tab from the Murage side panel in Chrome.", "https://shop.example", "If you allow a site, Sable can read, click and type there.", "Approved sites", "Activity", "Remove browser helper"].map(part => text.indexOf(part));
    expect(at).not.toContain(-1); expect(at).toEqual([...at].sort((a, b) => a - b)); expect(text.endsWith("Remove browser helper")).toBe(true);
    expect(text).not.toMatch(/Private input stays paused|Site access permits reading/);
  });
  it("R940 More stays as the owner left it while the app is open, for each bot", async () => {
    const one = bot(); await tab(one); await press(document.body, "More"); await tab(one); expect(inside().hidden).toBe(false);
    await press(document.body, "More"); await tab(one); expect(inside().hidden).toBe(true);
    await press(document.body, "More"); await tab({ ...one, id: `b${n}999` }); expect(inside().hidden).toBe(true);
  });
  it.each(["how it asks could not be read", "a failed save changed the approved sites"])("R940 More opens by itself when %s, and the owner may close it", async why => {
    modeFails = why.startsWith("how"); tasks = [task("lyon", "active", { sitesLowered: !modeFails })]; const one = bot(); await tab(one);
    expect(inside().hidden).toBe(false); await press(document.body, "More"); await settle(6000); expect(inside().hidden).toBe(true);
    await tab(one); expect(inside().hidden, "the same need never opens it twice").toBe(true);
  });
  it("R940 a connection that cannot be read is said without opening More", async () => {
    await tab(bot()); const answer = fetch; vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith("/browser-extension") ? Promise.reject(new Error("Murage is offline")) : answer(input, init)) as typeof fetch);
    await settle(6000); expect(inside().hidden).toBe(true);
    const alert = [...document.querySelectorAll('section[aria-label="Sable\'s browser connection"] [role="alert"]')]; expect(alert).toHaveLength(1); expect(alert[0]!.closest("[hidden]")).toBeNull();
  });
  it("R940 the choices have no box and no heading of their own; the screen choice stays on the row of its label", async () => {
    await tab(bot()); const choices = document.querySelector("[data-browses-with]")!;
    expect([...choices.classList].filter(name => /^(border|bg-|p-|rounded)/.test(name))).toEqual([]); expect(choices.querySelector("h1,h2,h3,h4")).toBeNull(); expect(choices.textContent).not.toMatch(/Browses with|Pick which browser/);
    expect(choices.querySelector('[role="group"]')!.getAttribute("aria-label")).toBe("Browses with"); expect(choices.querySelector("label select")).toBeTruthy();
  });
  it("a known Chrome that is closed is opened, not installed; Install comes only after it stays away", async () => {
    online = false; await tab(bot());
    expect(line()!.textContent).toBe("I can't reach your Chrome. It may be closed.Open Chrome"); expect(document.body.textContent).not.toContain("Install extension");
    await press(line(), "Open Chrome"); await settle(18_000);
    expect(document.querySelector("[data-connect-row]")!.textContent).toContain("Install extension");
  });
  it.each([["ready", "Sable uses your Chrome, directly: connected.", []], ["chrome_closed", "Sable uses your Chrome, directly: your Chrome is closed.", ["Open Chrome"]], ["allow_not_given", "Sable uses your Chrome, directly: Chrome hasn't let Murage in yet. Press Connect, then click Allow in Chrome.", ["Connect"]], ["allow_asked", "Sable uses your Chrome, directly: Chrome is waiting for your permission. Click Allow in Chrome.", ["Connect"]]] as const)("My Chrome (direct), %s: its own real state and the sharing sentence", async (state, text, acts) => {
    readiness = state === "allow_asked" ? "allow_not_given" : state; asked = state === "allow_asked"; await tab(direct());
    expect(line()!.textContent).toContain(`${text} Its tabs there are shared by all of Sable's chats.`); expect(buttons(line())).toEqual(acts);
  });
  const orange = () => [...document.querySelectorAll("[data-browser-tab] button")].filter(item => item.classList.contains("bg-accent")).map(item => item.textContent?.trim());
  it("My Chrome (direct): the page is headed Your Chrome, and until Chrome let Murage in there is no picture and no Take over, only the line and its one orange button", async () => {
    await tab(direct()); const heads = () => [...document.querySelectorAll(".browser-panel span")].map(item => item.textContent);
    expect(heads()).toContain("Your Chrome"); expect(heads()).not.toContain("Sable's browser"); expect(buttons(document.body)).toContain("Take over"); expect(orange()).toEqual([]);
    for (const [state, label] of [["chrome_closed", "Open Chrome"], ["allow_not_given", "Connect"], ["debugging_off", "Connect"], ["chrome_status_unknown", "Connect"]] as const) {
      n++; readiness = state; await tab(direct()); expect(document.querySelector(".browser-live-frame"), state).toBeNull(); expect(document.body.textContent, state).not.toMatch(/Connecting to browser|Take control|Take over/); expect(orange(), state).toEqual([label]);
    }
    n++; await tab(bot({ browserMode: "builtin", useMyChrome: false })); expect(heads()).toContain("Sable's browser");
    n++; await tab(bot({ browserMode: "builtin", useMyChrome: false, busy: true, pendingBrowserChoice: { mode: "chrome-extension" } })); expect(orange(), "a waiting switch").toEqual(["Switch now (stops all of Sable's running replies)"]);
  });
  it("My Chrome (direct): a page the owner has taken keeps its Hand back when Chrome was restarted or closed", async () => {
    for (const state of ["allow_not_given", "chrome_closed"]) { n++; readiness = state; held = true; await tab(direct()); expect(buttons(document.querySelector(".browser-panel")), state).toContain("Hand back"); expect(orange(), state).toHaveLength(1); }
  });
  it("My Chrome (direct): while the next browser waits the page stays, nothing says it is not connected, and Switch now is the one orange button", async () => {
    await tab(direct({ busy: true, pendingBrowserChoice: { mode: "builtin" } })); expect(document.querySelector(".browser-live-frame")).toBeTruthy(); expect(buttons(document.body)).toContain("Take over");
    expect(document.body.textContent).not.toContain("Not connected yet"); expect(orange()).toEqual(["Switch now (stops all of Sable's running replies)"]);
  });
  it("the switch button is in the tab when the chat's card is not on screen, or the chat has only a plain line", async () => {
    const waits = { busy: true, pendingBrowserChoice: { mode: "chrome-extension" }, browserMode: "builtin", useMyChrome: false }, label = "Switch now (stops all of Sable's running replies)";
    const big = bot({ ...waits, messages: [ask, card("c", "switch_running")] }); cleanup(); fixture.state.bots = [big]; mount(h(BrowserPanel, { bot: big, size: "expanded" } as never)); await settle(); expect(buttons(document.body)).toContain(label);
    n++; const checked = { ...card("c", "x"), tool: { name: browserUnavailableActivityName(BROWSER_CHECKED_REASON), ok: true } }; await tab(bot({ ...waits, messages: [ask, checked] })); expect(buttons(document.body)).toContain(label);
  });
  it("Chrome let Murage in but its page did not come: it says so and Try again asks once more", async () => {
    attach = "raw engine words"; await tab(direct()); expect(document.body.textContent).toContain("Chrome did not connect."); expect(document.body.textContent).not.toContain("raw engine");
    await press(document.querySelector(".browser-panel"), "Try again"); expect(posts().map(([url, body]) => [url, body.action])).toEqual([["/bot/browser", "retry"]]);
  });
  it("the bot's Chrome is away while another one is there: one orange button", async () => {
    online = false; others = ["x9"]; await tab(bot()); expect(buttons(line())).toEqual(["Open Chrome"]); expect(orange()).toEqual(["Authorize connection"]);
  });
  it("Connect in the tab asks Chrome, so its Allow appears, and the page comes once Chrome let Murage in", async () => {
    readiness = "allow_not_given"; await tab(direct()); expect(calls.filter(call => /\/bot\/browser(\?|$)/.test(call.url)), "nothing asks Chrome before the press").toEqual([]);
    await press(line(), "Connect"); expect(calls.filter(call => call.url === "/bot/browser?want=chrome-direct").length).toBe(1);
    readiness = "ready"; await settle(2600); expect(document.querySelector(".browser-live-frame")).toBeTruthy();
  });
  it("exactly one Chrome with the extension is chosen by itself; with several the owner picks", async () => {
    online = false; others = ["x9"]; await tab(bot({ browserExtensionProfileId: undefined }));
    const authorize = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === "Authorize connection")!;
    expect(document.querySelector('select[aria-label="Which Chrome?"]')).toBeNull(); expect(authorize().disabled).toBe(false);
    others = ["x9", "x8"]; await settle(2600); expect(document.querySelector('select[aria-label="Which Chrome?"]')).toBeTruthy(); expect(authorize().disabled).toBe(true);
  });
  it("the owner's Off for their browser: no choice says connected", async () => {
    for (const owner of [bot({ chrome: "off" }), direct({ chrome: "off" })]) {
      await tab(owner); expect(document.querySelector("[data-browses-with]")!.textContent).not.toMatch(/connected/);
    }
  });
  it("a screen permission already given is not said to ask first", async () => {
    await tab(bot({ hostComputerConsent: "allowed" })); expect([...document.querySelector<HTMLSelectElement>("[data-browses-with] label select")!.options].map(item => item.textContent)).toEqual(["Use my screen", "Never"]);
  });
  it("the screen row follows the level of the task shown, not the bot's default", async () => {
    const words = () => document.querySelector<HTMLSelectElement>("[data-browses-with] label select")!.options[0]!.textContent;
    const level = (autoApprove: boolean) => ({ autoApprove, fullAccess: autoApprove, noLimits: autoApprove });
    await tab(bot({ ...level(false), tasks: [{ threadId: "lyon", title: "Trip to Lyon", ...level(true) }] })); expect(words(), "a No limits task of a bot that asks").toBe("Use my screen");
    await tab(bot({ ...level(true), tasks: [{ threadId: "lyon", title: "Trip to Lyon", ...level(false) }] })); expect(words(), "a task that asks, of a No limits bot").toBe("Use my screen, ask me first");
    expect(document.querySelector("[data-no-limits-line]"), "the line about this chat's level").toBeNull();
    expect(document.body.textContent, "how the extension asks").toContain("Sable asks once per task.");
  });
  it.each([["no Chrome with the extension", []], ["one Chrome with the extension", ["x9"]]] as const)("a switch that waits is the one orange button: the setup row of the browser it leaves is hidden (%s)", async (_what, seen) => {
    online = false; others = [...seen]; await tab(bot({ browserExtensionProfileId: undefined, busy: true, pendingBrowserChoice: { mode: "builtin" } }));
    expect(orange()).toEqual(["Switch now (stops all of Sable's running replies)"]); expect(document.querySelector("[data-connect-row]")).toBeNull();
  });
  it("the bot's own browser: nothing of the owner's is connected, tabs are shared by its chats", async () => {
    await tab(bot({ browserMode: "builtin", useMyChrome: false }));
    expect(line()!.textContent).toBe("Sable uses its own browser. Nothing of yours is connected. Its tabs there are shared by all of Sable's chats.");
  });
  it("at No limits how the bot asks is one line and the screen row asks nothing; below it both are back, and nothing was written", async () => {
    const select = () => document.querySelector<HTMLSelectElement>('select[aria-label="If the browser tools can\'t do a step"]')!;
    await tab(bot({ noLimits: true, hostComputerConsent: "ask", tasks: [{ threadId: "lyon", title: "Trip to Lyon", autoApprove: true, fullAccess: true, noLimits: true }] }));
    expect(document.body.textContent).toContain("In this chat Sable is at No limits. It can act without asking. Murage may ask before it deletes accounts or a lot of data, but can miss some deletions.");
    expect(document.body.textContent).not.toMatch(/asks once per task|ask me first/i); expect(document.querySelector('[data-action="change-setup"]')).toBeNull();
    expect([...select().options].map(item => item.textContent)).toEqual(["Use my screen", "Never"]);
    await tab(bot({ hostComputerConsent: "ask" }));
    expect(document.body.textContent).toContain("Connected. Sable asks once per task."); expect(document.querySelector("[data-no-limits-line]")).toBeNull();
    expect([...select().options].map(item => item.textContent)).toEqual(["Use my screen, ask me first", "Never"]);
    expect(posts()).toEqual([]); expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
