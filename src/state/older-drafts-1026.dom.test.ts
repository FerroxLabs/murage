// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { A, browser, id, room } from "../testing/account-drafts";
import { action, attachment, oldBox, unsigned } from "../testing/unsigned-drafts";
import en from "../locales/en.json";

vi.mock("@/lib/updater", () => ({ useUpdaterState: () => ({ status: "available", version: "0.0.1" }) }));
vi.mock("@/lib/update-card", async original => ({ ...(await original<typeof import("@/lib/update-card")>()), useUpdateCardOpen: () => true }));

const sentence = en["composer.olderDrafts"], failure = en["composer.olderDraftsError"];
const own = "murage-draft:" + id, other = "murage-draft:" + room;
// What 1.0.25 leaves for a chat once its words were sent.
const sent = { v: 3, n: 4, text: "", att: [], mode: "chat", last: { s: "gone", a: "attempt", o: "acked" } };
const put = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));
let device: ReturnType<typeof browser>;
let restore: () => void;

beforeAll(() => {
  restore = installDOMHarness();
  HTMLElement.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  device = browser();
});
afterEach(() => {
  cleanup();
  device.dispose();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

const line = (text: string) => text.includes(sentence) ? "older" : text.includes(failure) ? "error" : null;
async function chat(kind: "bot" | "group" = "bot") {
  const page = await device.open(A, kind);
  const shown = line(page.visible());
  page.close();
  return shown;
}
async function banner() {
  vi.stubGlobal("muragebox", { updater: {} });
  const { UpdateBanner } = await import("../components/UpdateBanner");
  const view = mount(h(UpdateBanner));
  const text = document.body.textContent ?? "";
  view.unmount();
  if (!text.includes("0.0.1")) throw new Error("The update banner did not open");
  return line(text);
}
const everywhere = async () => [await chat(), await chat("group"), await banner()];

it.each<[string, Record<string, unknown>]>([
  ["a sent chat's empty record", { [own]: sent }],
  ["39 empty records", Object.fromEntries(Array.from({ length: 39 }, (_, i) => ["murage-draft:bot:blue:" + (i || "main"), sent]))],
  ["only spaces", { [own]: { ...sent, text: " \n" } }],
  ["empty side keys", { "murage-drafts": {}, "murage-draft-attachments": {}, "murage-draft-send-ids": [], "murage-draft-channel-modes": [], [oldBox]: [] }],
  ["empty rows in the side keys", { "murage-drafts": { [id]: "" }, "murage-draft-attachments": { [id]: [] }, "murage-draft-channel-modes": { [id]: "goal" } }],
])("P1 %s shows nothing in any chat or the update banner", async (_, stored) => {
  for (const [key, value] of Object.entries(stored)) put(key, value);
  expect(await everywhere()).toEqual([null, null, null]);
});

it.each<[string, string, unknown]>([
  ["words", own, { ...sent, text: "unsent words" }],
  ["a file", own, { ...sent, att: [attachment] }],
  ["a file added during a send", own, { ...sent, later: [attachment] }],
  ["a send in flight", own, { ...sent, out: { a: "attempt", fp: "print", entry: action() } }],
  ["words in the oldest map", "murage-drafts", { [id]: "unsent words" }],
  ["a file in the oldest map", "murage-draft-attachments", { [id]: [attachment] }],
  ["an unsigned send", oldBox, [unsigned("draft")]],
])("P2 %s shows the line in its own chat and the update banner, not in another chat", async (_, key, value) => {
  put(other, sent);
  put(key, value);
  expect(await everywhere()).toEqual(["older", null, "older"]);
});

it("P3 the x closes the line for that chat only, survives a restart and deletes nothing", async () => {
  put(own, { ...sent, text: "unsent words" });
  put(other, { ...sent, text: "more words" });
  const old = () => [localStorage.getItem(own), localStorage.getItem(other)];
  const before = old();
  const page = await device.open(A);
  const first = line(page.visible());
  await page.click("Dismiss");
  const closed = line(page.visible());
  page.close();
  expect({ first, closed, after: await everywhere(), old: old() }).toEqual({
    first: "older", closed: null, after: [null, "older", "older"], old: before,
  });
  const room = await device.open(A, "group");
  await room.click("Dismiss");
  room.close();
  expect([await everywhere(), old()]).toEqual([[null, null, null], before]);
});

it("P5 the old words never reach the box, before or after the x", async () => {
  put(own, { ...sent, text: "unsent words" });
  const page = await device.open(A);
  const before = [page.text(), page.visible().includes("unsent words")];
  await page.click("Dismiss");
  expect([before, page.text(), page.visible().includes("unsent words"), device.posts]).toEqual([["", false], "", false, []]);
});

it("P6 a broken record is no error; a storage that cannot be read is, and has no x", async () => {
  localStorage.setItem(other, "{");
  localStorage.setItem(oldBox, "[");
  const broken = await everywhere();
  const read = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(key => {
    if (key.startsWith("murage-draft:") || key === oldBox) throw new DOMException("unavailable");
    return read.call(localStorage, key);
  });
  const page = await device.open(A);
  const x = [...page.root.querySelectorAll("button")].some(node => node.getAttribute("aria-label") === "Dismiss");
  await act(async () => {});
  expect([broken, line(page.visible()), x]).toEqual([[null, null, null], "error", false]);
});
