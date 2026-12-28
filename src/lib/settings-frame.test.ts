// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings as a page (settings-page-2 DESIGN.md slice 1): who gets it, what it leaves alone in the store, what closes it
// and the one question on the way out. The page itself is src/e2e/settings-frame.human.spec.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState, openNotificationTarget, reducer, visibleNotificationThread, type Action, type AppState } from "@/state/store";
import { leavesSettingsFrame, settingsCover, settingsFrameFor, settingsFrameSwitch } from "./settings-frame";
import { holdForBotPage, leaveBotPage, leaveSettingsPage, registerBotPageLeave, registerSettingsFrameLeave, type SettingsFrameLeave } from "./settings-leave";

const bots = [
  { id: "sable", name: "Sable", threadId: "t-sable", messages: [], tasks: [{ threadId: "t-sable", title: "Launch", unread: false }] },
  { id: "moss", name: "Moss", threadId: "t-moss", messages: [], unread: true, tasks: [{ threadId: "t-moss", title: "Notes", unread: true }] },
] as unknown as AppState["bots"];
const base = { ...initialState, bots, selectedId: "sable", settingsFrame: true } as AppState;
const run = (state: AppState, ...actions: Action[]) => actions.reduce(reducer, state);

describe("who gets settings as a page", () => {
  it.each([
    ["the owner's desktop app or its Cloud window", true, false, true],
    ["a phone, tablet, paired computer or browser session", false, false, false],
    ["the owner's phone or browser on a Cloud home, which answers desktop", true, true, false],
    ["a surface that is not known yet", undefined, false, false],
  ] as const)("%s", (_, desktop, cloudBrowser, gets) => {
    expect(settingsFrameFor(desktop, cloudBrowser, true)).toBe(gets);
    expect(settingsFrameFor(desktop, cloudBrowser, false)).toBe(false);
  });

  it("desktop defaults on and respects an explicit off or denied storage", () => {
    expect(settingsFrameSwitch({ getItem: () => null })).toBe(true);
    expect(settingsFrameSwitch({ getItem: () => "off" })).toBe(false);
    expect(settingsFrameSwitch({ getItem: () => "on" })).toBe(true);
    expect(settingsFrameSwitch({ getItem: () => { throw new Error("no storage"); } })).toBe(false);
  });

  it("the switch is off, and nothing throws, when reading localStorage itself is refused", () => {
    const own = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } });
    try {
      expect(settingsFrameSwitch()).toBe(false);
      expect(settingsFrameFor(true, false)).toBe(false);
    } finally {
      if (own) Object.defineProperty(globalThis, "localStorage", own); else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("without the page nothing covers the chat and the panels close as before", () => {
    const before = { ...base, settingsFrame: false, computerOpen: true, inspectorOpen: true };
    for (const action of [{ type: "toggleSettings", open: true }, { type: "toggleAppSettings", open: true }] as Action[]) {
      const after = run(before, action);
      expect([settingsCover(after), after.computerOpen, after.inspectorOpen]).toEqual([false, false, false]);
      expect(run(after, { type: "select", id: "moss" })).toMatchObject({ settingsOpen: after.settingsOpen, appSettingsOpen: after.appSettingsOpen });
      expect(visibleNotificationThread(after)).toBe("t-sable");
    }
  });
});

describe("what stays under the page", () => {
  it("another bot's settings select nothing and mark nothing read (R3, R4)", () => {
    const after = run(base, { type: "toggleSettings", open: true, botId: "moss" });
    expect([after.settingsBotId, after.selectedId, after.activeView, after.bots[1]!.unread]).toEqual(["moss", "sable", "chat", true]);
  });

  it("an open computer or inspector panel is there again on return (R11)", () => {
    const after = run({ ...base, computerOpen: true, inspectorOpen: true }, { type: "toggleAppSettings", open: true }, { type: "toggleSettings", open: true, botId: "moss" }, { type: "toggleSettings", open: false });
    expect([after.computerOpen, after.inspectorOpen, settingsCover(after)]).toEqual([true, true, false]);
  });

  it("a covered chat is not on screen, so its alerts are shown (R4)", () => {
    expect(visibleNotificationThread(base)).toBe("t-sable");
    expect(visibleNotificationThread(run(base, { type: "toggleAppSettings", open: true }))).toBeNull();
  });

  it("a room under it keeps what comes in as unread; the same room in front does not (R4)", () => {
    const room = { id: "office", threadId: "t-office", name: "Office", memberIds: ["sable", "moss"], unread: false, messages: [], tasks: [{ threadId: "t-office", title: "Plan", createdAt: 1, unread: false, unreadCount: 0 }] };
    const front = { ...base, hydrated: true, groups: [room], selectedId: "office" } as unknown as AppState;
    const said = { type: "messageAdded", threadId: "t-office", message: { id: "m1", role: "bot", kind: "text", text: "Done", at: 5 } } as Action;
    const record = { type: "groupPatched", origin: { source: "stream" }, group: { id: "office", tasks: [{ threadId: "t-office", title: "Plan", createdAt: 1, unreadCount: 2 }] } } as unknown as Action;
    const marks = (state: AppState) => { const group = state.groups.find((each) => each.id === "office")!; return group.tasks!.map((task) => Boolean(task.unread)); };
    for (const came of [said, record]) {
      expect(marks(run(front, came))).toEqual([false]);
      expect(marks(run(front, { type: "toggleAppSettings", open: true }, came))).toEqual([true]);
    }
  });
});

describe("what goes out of settings", () => {
  const out: Action[] = [
    { type: "select", id: "moss" }, { type: "newTask", botId: "sable" }, { type: "switchTask", botId: "sable", threadId: "t-old" },
    { type: "newBot" }, { type: "duplicateBot", botId: "sable" }, { type: "createGroup", memberIds: ["sable"] }, { type: "toggleComputer", open: true }, { type: "toggleInspector", open: true },
    { type: "showToday" }, { type: "showNeedsYou" }, { type: "showHealth" }, { type: "showRoutines" }, { type: "showTeamMap" }, { type: "showAllChats" },
  ];
  it.each(out.map((action) => [action.type, action] as const))("%s closes the page, from Murage's and from a bot's", (_, action) => {
    for (const open of [{ type: "toggleAppSettings", open: true }, { type: "toggleSettings", open: true }] as Action[]) {
      const state = run(base, open);
      expect(leavesSettingsFrame(state, action)).toBe(true);
      expect(settingsCover(run(state, action))).toBe(false);
    }
  });

  it("another settings page, another bot's settings and a frame from the server stay in settings", () => {
    const app = run(base, { type: "toggleAppSettings", open: true });
    for (const action of [{ type: "toggleAppSettings", open: true, section: "models" }, { type: "toggleSettings", open: true, botId: "moss" }, { type: "toggleSettings", open: false }, { type: "botPatched", bot: { id: "sable", name: "Sable 2" } }] as unknown as Action[]) {
      expect([action.type, leavesSettingsFrame(app, action), settingsCover(run(app, action))]).toEqual([action.type, false, true]);
    }
  });

  it("a bot that arrives while settings are open does not change the chat under them", () => {
    const wren = { id: "wren", name: "Wren", threadId: "t-wren", messages: [], tasks: [] };
    const added = { type: "botAdded", source: "local", bot: wren } as unknown as Action;
    const under = run(base, { type: "toggleAppSettings", open: true }, added);
    expect([under.bots.some((each) => each.id === "wren"), under.selectedId, settingsCover(under)]).toEqual([true, "sable", true]);
    // In front, and in today's window, the new bot is what shows.
    expect(run(base, added).selectedId).toBe("wren");
    expect(run({ ...base, settingsFrame: false }, { type: "toggleAppSettings", open: true }, added).selectedId).toBe("wren");
  });

  it("a jump that a slow page load repeats later does not close settings opened since", () => {
    const app = run(base, { type: "toggleAppSettings", open: true });
    expect(settingsCover(run(app, { type: "focusMessage", threadId: "t-sable", messageId: "m1" }))).toBe(true);
  });
});

describe("one question on the way out (R15, R16)", () => {
  let off: (() => void) | null = null;
  afterEach(() => { off?.(); off = null; });

  /** The store's dispatch reduced to its gate and the reducer; React renders between presses, not inside one. */
  function app(start: AppState) {
    let state = start, seen = start;
    const dispatch = (action: Action): void => {
      if (holdForBotPage(seen, action, () => dispatch(action))) return;
      state = reducer(state, action);
    };
    return { dispatch, render: () => { seen = state; }, get state() { return state; } };
  }
  function guard(a: { dispatch: (action: Action) => void }) {
    const asked: Array<{ yes: () => void; out: boolean }> = [];
    const leave: SettingsFrameLeave = (yes, out) => { asked.push({ yes, out }); };
    off = registerSettingsFrameLeave(leave, () => a.dispatch({ type: "toggleAppSettings", open: false }));
    return asked;
  }
  const open = () => run(base, { type: "toggleAppSettings", open: true });
  const link = (a: ReturnType<typeof app>, then: () => void = () => undefined) => leaveSettingsPage(() => {
    a.dispatch({ type: "select", id: "moss" });
    a.dispatch({ type: "showAllChats" });
    a.dispatch({ type: "focusMessage", threadId: "t-moss", messageId: "m1" });
    then();
  });

  it("a link of several steps asks once; Keep editing leaves every step undone", async () => {
    const a = app(open()), asked = guard(a), call = vi.fn();
    link(a, call);
    await Promise.resolve();
    expect(asked.map((each) => each.out)).toEqual([true]);
    expect([a.state.selectedId, a.state.activeView, a.state.focusMessage ?? null, settingsCover(a.state)]).toEqual(["sable", "chat", null, true]);
    expect(call).not.toHaveBeenCalled();
  });

  it("Leave runs every step, in order, without asking again", async () => {
    const a = app(open()), asked = guard(a);
    link(a);
    await Promise.resolve();
    asked[0]!.yes();
    expect(asked).toHaveLength(1);
    expect([a.state.selectedId, a.state.activeView, a.state.focusMessage?.messageId, settingsCover(a.state)]).toEqual(["moss", "all-chats", "m1", false]);
  });

  it("a notification's way in is one question, whatever its steps, and asks nothing when it opens a dialog", () => {
    const old = { ...open(), bots: bots.map((each) => ({ ...each, tasks: [...each.tasks!, { threadId: `${each.threadId}-old`, title: "Old" }] })) } as unknown as AppState;
    const a = app(old), asked = guard(a);
    expect(openNotificationTarget(a.dispatch, { botId: "moss", threadId: "t-moss-old" }, a.state)).toBe(true);
    expect([asked.length, a.state.selectedId]).toEqual([1, "sable"]);
    expect(openNotificationTarget(a.dispatch, { threadId: "t-nobody" }, a.state)).toBe(false);
    openNotificationTarget(a.dispatch, { threadId: "t-moss", reconnectIncidentId: "r1" }, a.state);
    expect(asked).toHaveLength(1);
    asked[0]!.yes();
    expect([asked.length, a.state.selectedId, settingsCover(a.state)]).toEqual([1, "moss", false]);
  });

  it("the page is closed before the steps, so one that comes later from the server asks nothing", async () => {
    const a = app(open()), asked = guard(a);
    let answer!: () => void;
    leaveSettingsPage(() => { void new Promise<void>((done) => { answer = done; }).then(() => a.dispatch({ type: "select", id: "moss" })); });
    asked[0]!.yes();
    expect(settingsCover(a.state)).toBe(false);
    a.render();
    answer();
    await Promise.resolve();
    await Promise.resolve();
    expect([asked.length, a.state.selectedId]).toEqual([1, "moss"]);
  });

  it("answered at once, the whole way goes through; a later press asks anew", () => {
    const a = app(open()), asked = vi.fn();
    off = registerSettingsFrameLeave((yes) => { asked(); yes(); }, () => a.dispatch({ type: "toggleAppSettings", open: false }));
    leaveSettingsPage(() => { a.dispatch({ type: "select", id: "moss" }); a.dispatch({ type: "showToday" }); });
    expect([asked.mock.calls.length, a.state.activeView]).toEqual([1, "today"]);
    a.dispatch({ type: "toggleAppSettings", open: true });
    a.render();
    a.dispatch({ type: "select", id: "moss" });
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("another settings page is not a way out, and a link says which it is", () => {
    const a = app(run(base, { type: "toggleSettings", open: true, botId: "sable" })), asked = guard(a);
    a.dispatch({ type: "toggleSettings", open: true, botId: "moss" });
    expect(asked.map((each) => each.out)).toEqual([false]);
    leaveBotPage(() => undefined);
    leaveSettingsPage(() => undefined);
    expect(asked.map((each) => each.out)).toEqual([false, false, true]);
  });

  it("without the page a link never asks: today's window floats and stays", () => {
    const ask = vi.fn(), went = vi.fn();
    off = registerBotPageLeave(() => ask);
    leaveSettingsPage(went);
    expect([ask.mock.calls.length, went.mock.calls.length]).toEqual([0, 1]);
  });
});
