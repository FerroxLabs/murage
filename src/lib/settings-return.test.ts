// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The way back from the full Settings page, as pure cases: settings-page-2 DESIGN.md R1, R2 and E1 to E6.
import { describe, expect, it } from "vitest";
import en from "@/locales/en.json";
import pack from "@/locales/en-settings/settings.json";
import { createSettingsOrigin, settingsBackWords, settingsEscStep, settingsOriginOf, type ReturnState, type SettingsEscState } from "./settings-return";

const world = (patch: Partial<ReturnState> = {}): ReturnState => ({
  activeView: "chat",
  selectedId: "sable",
  bots: [
    { id: "sable", name: "Sable", threadId: "t-launch", tasks: [{ threadId: "t-old", title: "Older" }, { threadId: "t-launch", title: "Launch day plan" }] },
    { id: "moss", name: "Moss", threadId: "t-moss" },
  ],
  groups: [{ id: "office", name: "Alex's office", threadId: "t-room" }, { id: "pair", name: "Sable and Moss", threadId: "t-pair", dm: true }],
  ...patch,
});
const words = { ...en, ...pack } as Record<string, string>;
const say = ({ key, params }: { key: string; params?: Record<string, string> }) => {
  expect(words[key], key).toBeTypeOf("string");
  return words[key]!.replace(/\{(\w+)\}/g, (_, name: string) => params![name]!);
};

describe("R1: the origin is the view, the bot or room, the thread and the focused element", () => {
  const places: Array<[string, Partial<ReturnState>, string]> = [
    ["Today", { activeView: "today" }, "t-launch"],
    ["Needs you", { activeView: "needs-you" }, "t-launch"],
    ["Routines", { activeView: "routines" }, "t-launch"],
    ["Health", { activeView: "health" }, "t-launch"],
    ["a room", { selectedId: "office" }, "t-room"],
    ["a chat", {}, "t-launch"],
  ];
  it.each(places)("from %s", (_, patch, threadId) => {
    const state = world(patch);
    const before = structuredClone(state);
    const origin = createSettingsOrigin<string>();
    origin.open(state, "gear");
    expect(origin.current()).toEqual({ view: state.activeView, selectedId: state.selectedId, threadId, opener: "gear" });
    expect(state).toEqual(before);
    expect(origin.close()).toEqual({ view: state.activeView, selectedId: state.selectedId, threadId, opener: "gear" });
    expect(origin.current()).toBeNull();
  });

  it("keeps the first record while settings stay open, whatever is shown in them", () => {
    const origin = createSettingsOrigin<string>();
    origin.open(world({ activeView: "today" }), "gear");
    origin.open(world({ selectedId: "moss" }), "a row inside settings");
    expect(origin.current()).toMatchObject({ view: "today", selectedId: "sable", opener: "gear" });
  });

  it("each record belongs to its own window", () => {
    const first = createSettingsOrigin(), second = createSettingsOrigin();
    first.open(world({ activeView: "routines" }), null);
    second.open(world({ selectedId: "office" }), null);
    expect([first.current()?.view, second.current()?.selectedId]).toEqual(["routines", "office"]);
  });

  it("has no thread when nothing is selected", () => {
    expect(settingsOriginOf(world({ selectedId: "" }), null).threadId).toBeNull();
  });
});

describe("R2: Back names the place, on the button and aloud", () => {
  const words2 = (patch: Partial<ReturnState>, now: ReturnState = world(patch)) => {
    const back = settingsBackWords(settingsOriginOf(world(patch), null), now);
    return [say(back.label), say(back.name)];
  };
  it.each([
    ["today", "Back to Today"], ["needs-you", "Back to Needs you"], ["routines", "Back to Routines"], ["health", "Back to Health"],
    ["all-chats", "Back to All chats"], ["team-map", "Back to Team map"], ["skill-recorder", "Back to Teach a skill"],
  ] as const)("from %s", (activeView, text) => expect(words2({ activeView })).toEqual([text, text]));

  it("from a chat says which chat, with whom", () => {
    expect(words2({})).toEqual(["Back to chat", "Back to Launch day plan, chat with Sable"]);
    expect(words2({ selectedId: "moss" })).toEqual(["Back to chat", "Back to chat with Moss"]);
  });

  it("from a room", () => expect(words2({ selectedId: "office" })).toEqual(["Back to the room", "Back to Alex's office, room"]));

  it("a channel between two bots reads as a chat", () => expect(words2({ selectedId: "pair" })).toEqual(["Back to chat", "Back to chat"]));

  it("says the name the bot has now", () => {
    const renamed = world();
    renamed.bots = renamed.bots.map((bot) => (bot.id === "sable" ? { ...bot, name: "Wren" } : bot));
    expect(words2({}, renamed)[1]).toBe("Back to Launch day plan, chat with Wren");
  });
});

describe("Esc: one press does one thing, in this order", () => {
  const all: SettingsEscState = { dialogOpen: true, layerOpen: true, search: "fax", jumped: true, unsaved: true };
  const none: SettingsEscState = { dialogOpen: false, layerOpen: false, search: "", jumped: false, unsaved: false };
  it("E1 closes a dialog before anything else", () => expect(settingsEscStep(all)).toBe("close-dialog"));
  it("E2 closes the chooser, a menu or a picker", () => expect(settingsEscStep({ ...all, dialogOpen: false })).toBe("close-layer"));
  it("E3 clears the search", () => expect(settingsEscStep({ ...all, dialogOpen: false, layerOpen: false })).toBe("clear-search"));
  it("E4 goes back to the page you jumped from", () => expect(settingsEscStep({ ...none, jumped: true, unsaved: true })).toBe("jump-back"));
  it("E5 asks when an editor holds a draft", () => expect(settingsEscStep({ ...none, unsaved: true })).toBe("ask-leave"));
  it("E6 returns", () => expect(settingsEscStep(none)).toBe("return"));
  it("a search of spaces holds no words", () => expect(settingsEscStep({ ...none, search: "  " })).toBe("return"));
  it("E5 then Esc again is Keep editing", () => {
    expect(settingsEscStep({ ...none, unsaved: true, dialogOpen: true })).toBe("close-dialog");
  });
});
