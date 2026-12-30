// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN browser-1028 R1/R4: the state of one chat, for the card and the Browser tab alike.
import { describe, expect, it } from "vitest";
import { chatBrowserState, otherLiveTasks, type BrowserBotFacts, type BrowserExtensionFacts, type BrowserTaskFacts } from "./browser-chat-state.ts";

const CAN = ["app_resume_v1"];
const ext = (rest: Partial<BrowserBotFacts> = {}): BrowserBotFacts => ({ browserMode: "chrome-extension", browserExtensionProfileId: "p1", ...rest });
const task = (threadId: string, state: string, rest: Partial<BrowserTaskFacts> = {}): BrowserTaskFacts => ({ bindingId: `${threadId}-${state}`, threadId, profileId: "p1", clientId: "owner", state, generation: 7, ...rest });
const on = (bindings: BrowserTaskFacts[] = [], profiles = [{ profileId: "p1", browser: "chromium", capabilities: CAN }]): BrowserExtensionFacts => ({ profiles, bindings });
const others = (n: number) => Array.from({ length: n }, (_, i) => ({ profileId: `x${i}`, browser: "chromium", capabilities: CAN }));

describe("chatBrowserState", () => {
  // main = the bot's main chat; lyon = a task chat. Every row holds in both, with 1 and 10 chats and 1 and 3 Chromes online.
  describe.each([["main", 0, 0], ["lyon", 0, 0], ["main", 9, 2], ["lyon", 9, 2]] as const)("in %s beside %i other chats and %i other Chromes", (chat, chats, chromes) => {
    const crowd = Array.from({ length: chats }, (_, i) => task(`chat${i}`, (["active", "paused", "stopped"] as const)[i % 3]!));
    const status = (mine: BrowserTaskFacts[]) => ({ ...on([...mine, ...crowd]), profiles: [...others(chromes), ...on().profiles] });
    const kind = (bot: BrowserBotFacts, facts: BrowserExtensionFacts | null, direct?: string, opened?: boolean) => chatBrowserState(bot, chat, facts, direct, opened).kind;
    it("1 the chosen Chrome does not answer: offline, also while another chat's or this chat's task is stopped, and never ready", () => {
      expect(kind(ext(), { ...status([task(chat, "stopped")]), profiles: others(chromes) })).toBe("offline");
      expect(kind(ext(), { ...status([task(chat, "offline")]), profiles: others(chromes) })).toBe("offline");
    });
    it("1 to 2/3: Chrome was opened and still does not answer: choose among the ones online, else set up", () => {
      expect(kind(ext(), { profiles: others(chromes) }, undefined, true)).toBe(chromes ? "choose" : "setup");
    });
    it("1d direct: its own three states, and ready only at ready", () => {
      const direct = { browserMode: "chrome-direct" as const };
      expect(["chrome_closed", "allow_not_given", "debugging_off", "chrome_status_unknown", undefined, "ready"].map(state => kind(direct, status([]), state))).toEqual(["closed", "allow", "debugging", "unknown", "unknown", "ready"]);
    });
    it("2 and 3 none was ever chosen", () => {
      expect(kind(ext({ browserExtensionProfileId: undefined }), status([]))).toBe("choose");
      expect(kind(ext({ browserExtensionProfileId: undefined }), { profiles: [{ profileId: "e", browser: "edge" }] })).toBe("setup");
    });
    it("4 this chat's newest task is stopped, whatever another chat does", () => {
      expect(chatBrowserState(ext(), chat, status([task(chat, "stopped", { bindingId: "old" }), task(chat, "stopped", { bindingId: "new" }), task("elsewhere", "active")]))).toMatchObject({ kind: "stopped", task: { bindingId: "new" } });
    });
    it("5 paused, with the reason and whether Murage can resume it", () => {
      expect(chatBrowserState(ext(), chat, status([task(chat, "paused")]))).toMatchObject({ kind: "paused", cut: false, resume: true });
      for (const reason of [{ pausedReason: "connection_lost" }, { pausedReason: "uncertain" }, { outcomeUnknown: true }]) expect(chatBrowserState(ext(), chat, status([task(chat, "paused", reason)]))).toMatchObject({ kind: "paused", cut: true });
      expect(chatBrowserState(ext(), chat, on([task(chat, "paused")], [{ profileId: "p1", browser: "chromium", capabilities: [] }]))).toMatchObject({ kind: "paused", resume: false });
      expect(kind(ext(), status([task(chat, "paused", { pausedReason: "handoff" })]))).toBe("handoff");
    });
    it("6 the owner's new choice waits, for a reply or for a paused step", () => {
      const waits = { browserMode: "builtin" as const, pendingBrowserChoice: { mode: "chrome-extension" } };
      expect(chatBrowserState({ ...waits, tasks: [{ busy: true }] }, chat, on([task("elsewhere", "paused")]))).toEqual({ kind: "switching", to: "chrome-extension", paused: false });
      expect(chatBrowserState(waits, chat, on([task("elsewhere", "paused")]))).toEqual({ kind: "switching", to: "chrome-extension", paused: true });
    });
    it("8 ready only when this chat can act: its Chrome is online and its newest task is neither stopped nor paused", () => {
      expect(kind(ext(), status([]))).toBe("ready");
      expect(kind(ext(), status([task(chat, "stopped", { bindingId: "old" }), task(chat, "active")]))).toBe("ready");
      expect(kind(ext(), status([task(chat, "stopped")]))).not.toBe("ready");
    });
    it("a paired outside client's task and another Chrome's task are not this chat's", () => {
      expect(kind(ext(), status([task(chat, "active"), task(chat, "stopped", { clientId: "codex" }), task(chat, "stopped", { profileId: "x9" })]))).toBe("ready");
    });
  });
  it("the bot's own browser needs nothing, and a status that could not be read claims nothing", () => {
    expect(chatBrowserState({}, "main", on())).toEqual({ kind: "own" });
    expect(chatBrowserState(ext(), "main", null)).toEqual({ kind: "unknown" });
  });
});
it.each(["chrome-extension", "chrome-direct"] as const)("the owner's Off for their browser: %s is not used, whatever Chrome does", (browserMode) => {
  const off = { browserMode, chrome: "off" as const, browserExtensionProfileId: "p" };
  expect(chatBrowserState(off, "main", { profiles: [{ profileId: "p", browser: "chrome" }], bindings: [] }, "ready")).toEqual({ kind: "own" });
  expect(chatBrowserState({ ...off, chrome: "on" }, "main", { profiles: [{ profileId: "p", browser: "chrome" }], bindings: [] }, "ready").kind).toBe("ready");
});
it("other chats are listed only while their newest task is live, once each, never this chat", () => {
  const status = on([task("a", "stopped"), task("a", "active", { bindingId: "a2" }), task("b", "active"), task("b", "stopped", { bindingId: "b2" }), task("c", "paused"), task("here", "active"), task("d", "offline")]);
  expect(otherLiveTasks(ext(), "here", status).map(item => [item.threadId, item.bindingId])).toEqual([["a", "a2"], ["c", "c-paused"]]);
  expect(otherLiveTasks({ browserMode: "chrome-direct" }, "here", status)).toEqual([]);
});
