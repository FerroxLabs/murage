// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MEMLISTPREPARING-1029: right after an update the server has no list yet and answers no rows with preparing:true and its own
// line (server/memory/owner-list.ts, OWNER_PREPARING_NOTICE). No rows then says nothing about what is remembered, so the three
// places that show a project's or a channel's memories show that line, and never "nothing remembered" or a count of 0.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkReloadedText, draftCases, tryDraftSave } from "@/testing/memory-drafts";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import type { Group } from "@/state/store";
import { MemorySection } from "./ChannelDetailsPanel";
import { ProjectMemoryCard } from "./ProjectPage";
import { ProjectMemory } from "./ProjectSettingsDialog";

const LINE = "Your memories are being put in order after the update. Search works in the meantime.";
const group = { id: "g-fixture", name: "Fixture", bulletin: "", threadId: "t-fixture" } as unknown as Group;
let clean: () => void, listed: object;
beforeEach(() => {
  clean = installDOMHarness();
  api.mockReset();
  api.mockImplementation(async (path: string) => path === "/api/memory/status" ? { scopes: [{ id: "s1", kind: "room", ownerKey: "g-fixture" }] } : listed);
});
afterEach(() => clean());

const PLACES = [
  { place: "the project's settings", element: () => createElement(ProjectMemory, { group }), empty: "Nothing remembered for this project yet." },
  { place: "the project's page", element: () => createElement(ProjectMemoryCard, { group, onManage: () => {} }), empty: "Memory · 0" },
  { place: "the channel's details", element: () => createElement(MemorySection, { group }), empty: "Nothing is remembered from Fixture yet." },
];
const text = async (element: ReturnType<typeof createElement>) => { mount(element); for (let i = 0; i < 6; i++) await settle(); return document.body.textContent ?? ""; };

it.each(PLACES)("$place: a list still being put in order says so and claims nothing is missing", async ({ element, empty }) => {
  listed = { records: [], preparing: true, searchNotice: LINE };
  const words = await text(element());
  expect(words).toContain(LINE);
  expect(words).not.toContain(empty);
});

it.each(PLACES)("$place: a finished list with nothing in it still says that", async ({ element, empty }) => {
  listed = { records: [] };
  const words = await text(element());
  expect(words).toContain(empty);
  expect(words).not.toContain(LINE);
});

it("the channel list never infers who can read a memory from its storage scope", async () => {
  listed = { records: [{ id: "p", version: 1, text: "The meeting is on Monday.", scopeKind: "room" }] };
  const words = await text(createElement(MemorySection, { group }));
  expect(words).toContain("The meeting is on Monday.");
  expect(words).not.toContain("Only the bots in here can see it.");
});

it("a project with no reply yet does not show zero", async () => {
  listed = new Promise(() => {});
  expect(await text(PLACES[1].element())).not.toContain("Memory · 0");
});

const kept = { id: "project-line", version: 3, text: "The meeting is on Monday.", scopeKind: "room", kind: "fact", state: "active" };

it("R3 failed project search retains the last page without an empty claim", async () => {
  listed = { records: [kept] };
  await text(PLACES[0].element());
  api.mockRejectedValueOnce(new Error("offline"));
  const field = document.querySelector<HTMLInputElement>("input[aria-label]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "meeting");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const shown = document.body.textContent!;
  expect([shown.includes("offline"), shown.includes(kept.text), shown.includes("No memories match.")]).toEqual([true, true, false]);
});

it.each([0, 2])("R3 versioned Forget refreshes the other project view (%i)", async place => {
  listed = { records: [kept] };
  await text(PLACES[1].element()); await text(PLACES[place].element());
  const forget = [...document.querySelectorAll("button")].find(entry => entry.textContent === "Forget")!;
  listed = { records: [] };
  await act(async () => forget.click()); await act(async () => forget.click()); await settle();
  const body = api.mock.calls.map(([, init]) => JSON.parse(init?.body ?? "{}")).find(body => body.action === "forget");
  expect([body?.expectedHead, document.body.textContent!.includes(kept.text)]).toEqual([{ state: "record", recordId: kept.id, version: 3 }, false]);
});

it.each([0, 2])("R4 safety copy survives reload %i", async place => {
  listed = { records: [kept] };
  await text(PLACES[place].element());
  const forget = [...document.querySelectorAll("button")].find(entry => entry.textContent === "Forget")!;
  listed = { records: [] };
  api.mockResolvedValueOnce({ rescueCopies: [{ place: "backup folder", date: "yesterday" }] });
  await act(async () => forget.click()); await act(async () => forget.click()); await settle();
  const result = document.body.textContent!;
  expect([result.includes(kept.text), result.includes("backup folder"), result.includes("Forgotten.")]).toEqual([false, true, false]);
});

it.each([0, 2])("R4 lost room answer survives reload %i", async place => {
  listed = { records: [kept] };
  await text(PLACES[place].element());
  api.mockRejectedValueOnce(new Error("offline"));
  await act(async () => [...document.querySelectorAll("button")].find(entry => entry.textContent === "Forget")!.click());
  await clickRoom("Forget this?"); await settle();
  expect(document.body.textContent).toContain("offline");
});

async function forgetLine(place: number) {
  const other = { ...kept, id: "ink", text: "Green ink" };
  listed = { records: [{ ...kept, text: "Blue paper\nGreen ink" }, other] };
  await text(PLACES[place].element());
  await clickRoom("Edit");
  const writer = mount(PLACES[0].element());
  await settle(); await settle();
  listed = { records: [{ ...kept, version: 4, text: "Blue paper" }] };
  await act(async () => [...writer.container.querySelectorAll("button")].filter(entry => entry.textContent === "Forget")[1].click());
  await act(async () => [...writer.container.querySelectorAll("button")].find(entry => entry.textContent === "Forget this?")!.click());
  await settle(); writer.unmount();
}

it.each([0, 2])("R6 untouched room follows Forget %i", async place => {
  await forgetLine(place);
  expect([document.querySelector("textarea")?.value, document.body.textContent?.includes("Green ink")]).toEqual(["Blue paper", false]);
  await fillRoom(document.querySelector("textarea")!, "White paper");
  await clickRoom("Save");
  expect(roomWrites("correct")).toEqual([{ action: "correct", id: kept.id, version: 4, text: "White paper" }]);
});

const clickRoom = async (label: string) => act(async () => [...document.querySelectorAll("button")].find(entry => entry.textContent === label)?.click());
const fillRoom = async (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const roomWrites = (action: string) => api.mock.calls.map(([, init]) => JSON.parse(init?.body ?? "{}")).filter(body => body.action === action);

it.each([0, 2])("R5 confirm room Forget %i", async place => {
  listed = { records: [kept] };
  await text(PLACES[place].element());
  const first = [...document.querySelectorAll("button")].find(entry => entry.textContent === "Forget")!;
  await act(async () => first.click());
  expect([roomWrites("forget"), first.isConnected, first.textContent, document.querySelector("dialog,[role=dialog]")]).toEqual([[], true, "Forget this?", null]);
  listed = { records: [] };
  await act(async () => first.click());
  expect(roomWrites("forget").map(body => body.expectedHead)).toEqual([{ state: "record", recordId: kept.id, version: 3 }]);
});

it("R5 project search keeps the correction", async () => {
  listed = { records: [kept] };
  await text(PLACES[0].element());
  await clickRoom("Edit");
  await fillRoom(document.querySelector("textarea")!, "Thursday");
  let finish!: () => void;
  listed = new Promise(resolve => { finish = () => resolve({ records: [kept] }); });
  await fillRoom(document.querySelector<HTMLInputElement>("input[aria-label]")!, "meeting");
  await act(async () => finish());
  expect([roomWrites("list").at(-1).query, document.querySelector("textarea")?.value, document.body.textContent?.includes("This changed")]).toEqual(["meeting", "Thursday", false]);
});

it("R5 channel refusal keeps all 4097 characters", async () => {
  listed = { records: [kept] };
  await text(PLACES[2].element());
  await clickRoom("Edit");
  const long = "x".repeat(4097);
  await fillRoom(document.querySelector("textarea")!, long);
  api.mockRejectedValueOnce(Object.assign(new Error("INVALID_MEMORY_TEXT"), { status: 400 }));
  await clickRoom("Save");
  expect([roomWrites("correct")[0]?.text.length, document.querySelector("textarea")?.value.length, document.body.textContent?.includes("This changed")]).toEqual([4097, 4097, false]);
  await fillRoom(document.querySelector("textarea")!, "Shorter");
  await clickRoom("Save");
  expect(roomWrites("correct")[1]).toMatchObject({ text: "Shorter", version: 3 });
});

function expectRoomConflict(place: number) {
  const role = place === 2 ? "alert" : "status";
  const message = place === 2 ? "This changed elsewhere, so it was reloaded. Try again." : "This changed while you were looking. Here is the latest.";
  expect([...document.querySelectorAll(`[role="${role}"]`)].map(node => node.textContent)).toContain(message);
}

it.each([0, 2])("room conflict and explicit reload %i", async place => {
  listed = { records: [kept] };
  await text(PLACES[place].element());
  await clickRoom("Edit");
  await fillRoom(document.querySelector("textarea")!, "Thursday");
  listed = { records: [{ ...kept, version: 4, text: "Friday" }] };
  api.mockRejectedValueOnce(Object.assign(new Error("This memory changed. Refresh and try again."), { status: 400 }));
  await clickRoom("Save");
  expect([roomWrites("correct")[0]?.version, document.querySelector("textarea")?.value, document.body.textContent?.includes("Friday")]).toEqual([3, "Thursday", true]);
  expectRoomConflict(place);
  expect(document.querySelector("textarea")?.readOnly).toBe(true);
  await clickRoom("Reload");
  expect(document.querySelector("textarea")?.value).toBe("Friday");
  await fillRoom(document.querySelector("textarea")!, "Thursday");
  await clickRoom("Save");
  expect(roomWrites("correct").map(body => [body.version, body.text])).toEqual([[3, "Thursday"], [4, "Thursday"]]);
});

it("R5 project search keeps the opening version", async () => {
  listed = { records: [kept] };
  await text(PLACES[0].element());
  await clickRoom("Edit");
  await fillRoom(document.querySelector("textarea")!, "Thursday");
  listed = { records: [{ ...kept, version: 4, text: "Friday" }] };
  await fillRoom(document.querySelector<HTMLInputElement>("input[aria-label]")!, "day");
  expect([document.querySelector("textarea")?.value, document.body.textContent?.includes("This changed")]).toEqual(["Thursday", false]);
  await clickRoom("Save");
  expect(roomWrites("correct")[0]).toMatchObject({ id: kept.id, version: 3, text: "Thursday" });
});

it("R6 a passive line change alone cannot advance a typed draft", async () => {
  listed = { records: [{ ...kept, text: "Blue paper\nGreen ink" }] };
  await text(PLACES[0].element());
  await clickRoom("Edit");
  await fillRoom(document.querySelector("textarea")!, "My note");
  listed = { records: [{ ...kept, version: 4, text: "Blue paper" }] };
  await fillRoom(document.querySelector<HTMLInputElement>("input[aria-label]")!, "paper");
  expect(document.querySelector("textarea")?.value).toBe("My note");
  await clickRoom("Save");
  expect(roomWrites("correct")[0]).toMatchObject({ version: 3, text: "My note" });
});

it.each([0, 2].flatMap(place => draftCases.map(test => ({ ...test, place }))))("R7 room $place $path", async ({ place, original, draft, fact, intermediate, current }) => {
  const other = { ...kept, id: "other", text: fact };
  listed = { records: [{ ...kept, text: original }, other] };
  await text(PLACES[place].element());
  await clickRoom("Edit");
  const box = () => document.querySelector("textarea");
  await fillRoom(box()!, draft);
  const stale = () => api.mockRejectedValueOnce(Object.assign(new Error("MEMORY_VERSION_CONFLICT"), { status: 400 }));
  if (intermediate) {
    listed = { records: [{ ...kept, version: 4, text: intermediate }, other] };
    stale(); await clickRoom("Save");
  }
  const writer = mount(PLACES[0].element());
  await settle(); await settle();
  const version = intermediate ? 5 : 4;
  listed = { records: [{ ...kept, version, text: current }] };
  await act(async () => [...writer.container.querySelectorAll("button")].filter(entry => entry.textContent === "Forget")[1].click());
  await act(async () => [...writer.container.querySelectorAll("button")].find(entry => entry.textContent === "Forget this?")!.click());
  await settle(); writer.unmount();
  if (!intermediate) api.mockRejectedValueOnce(new Error("MEMORY_NOT_FOUND"));
  await tryDraftSave(document);
  expect([roomWrites("correct").map(body => [body.version, body.text]), box()?.value, box()?.readOnly]).toEqual([[[3, draft]], draft, true]);
  expectRoomConflict(place);
  await clickRoom("Reload");
  expect([box()?.value, box()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(document, draft);
  await fillRoom(box()!, "New notes");
  await clickRoom("Save");
  expect(roomWrites("correct")[1]).toMatchObject({ version, text: "New notes" });
});
