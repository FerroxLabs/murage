// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// q1026-capture section C (SEAN YES :15131): after a stored forget by id, Settings > Memory "Saved notes" lists each line the answer names as
// "Also remembered: <line>" with ONE action, "Forget these too", that sends exactly those ids (lines-forget); an answer with no `also` lists
// nothing. The shipped MemoryNotesCard is drawn; only `api` answers here (the door's own answer and the lines-forget effect are proven on a
// booted server by W-SC1, server/memcore-capture-1026-api.test.ts). Owners: this witness and section C = q1026-capture (MAIN-RULING :15131);
// MemoryNotesCard = q1026-memsettings (edited under :15131).
import { setLocale, t } from "@/lib/i18n";
import { installDOMHarness } from "@/testing/dom-harness";
import { beforeAll } from "vitest";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onTestFinished, afterEach, expect, it, vi } from "vitest";

const sent: Array<Record<string, unknown>> = [];
let forgetAnswer: Record<string, unknown> = {};
let linesAnswer: Record<string, unknown> | undefined;
const NOTES = [{ noteId: "nr_alsodog", botId: "fixture-ada", place: "direct:fixture-ada", text: "Owner's dog: Rex", at: 1_700_000_000_000, state: "active", pinned: false },
  { noteId: "nr_alsogate", botId: "fixture-ada", place: "direct:fixture-ada", text: "Gate code sorrelfen31", at: 1_700_000_000_001, state: "active", pinned: false }];
beforeAll(() => installDOMHarness());
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [{ id: "fixture-ada", name: "Ada" }], groups: [] } }),
  api: async (_path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push(body);
    if (body.action === "notes-list") return { notes: NOTES, waiting: [] };
    if (body.action === "notes-forget") return forgetAnswer;
    if (body.action === "forget-similar") return { removed: body.ids };
    if (body.action === "lines-forget" && linesAnswer) return linesAnswer;
    if (body.action === "lines-forget") return forgetAnswer.rescueCopies ? { lines: 1, stored: false, done: false, rescueCopies: forgetAnswer.rescueCopies } : { lines: (body.lines as unknown[]).length, stored: true, done: false };
    throw Object.assign(new Error("unexpected"), { status: 400 });
  },
}));

let root: Root | undefined, host: HTMLElement | undefined;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); sent.length = 0; });
const card = () => document.querySelector<HTMLElement>('[data-testid="memory-notes"]');
const button = (label: string) => [...(card()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(item => item.getAttribute("aria-label") === label || item.textContent === label);
async function press(label: string) { const target = button(label); if (target) await act(async () => { target.click(); }); }
async function settle() { for (let i = 0; i < 20; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
async function forgetNote(text: string, label = `Forget: ${text}`, confirm = "Forget it") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { MemoryNotesCard } = await import("./MemoryNotesCard");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(h(MemoryNotesCard)));
  await settle();
  await press(label);
  await press(confirm);
  await settle();
}
const also = () => [...(card()?.querySelectorAll<HTMLElement>('[data-testid="memory-notes-also"] li') ?? [])].map(item => item.textContent);

it("W-SC2 a stored forget by id that names other lines lists each as 'Also remembered', and 'Forget these too' sends exactly those ids (section C)", async () => {
  forgetAnswer = { notes: 1, entries: 1, stored: true, done: false, pending: ["engine-sessions"], also: [{ id: "m-rex", threadId: "t-said", text: "His name is Rex." }] };
  await forgetNote("Owner's dog: Rex");
  expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
  const listed = also(), offered = Boolean(button("Forget these too"));
  await act(async () => card()!.querySelector<HTMLInputElement>('[data-testid="memory-notes-also"] input[type=checkbox]')!.click());
  await press("Forget these too");
  await settle();
  const lines = sent.filter(body => body.action === "lines-forget");
  expect({ listed, offered, lines, after: also(), said: card()?.querySelector('[role="status"]')?.textContent })
    .toEqual({ listed: ["Also remembered: His name is Rex."], offered: true, lines: [{ action: "lines-forget", lines: [{ id: "m-rex", threadId: "t-said" }] }], after: [], said: t("memorySettings.forgetHeld.title") });
});

it("W-SC3 a forget whose answer names no other line lists nothing and offers no 'Forget these too' (section C: no match = reply unchanged)", async () => {
  forgetAnswer = { notes: 1, entries: 1, stored: true, done: false, pending: ["engine-sessions"] };
  await forgetNote("Gate code sorrelfen31");
  expect({ forgot: sent.some(body => body.action === "notes-forget"), listed: also(), offered: Boolean(button("Forget these too")) }).toEqual({ forgot: true, listed: [], offered: false });
});

it("H130-card shows both safety copies even when a legacy cleanup is also pending", async () => {
  forgetAnswer = { stored: false, pending: ["legacy-copy", "rescue-copy"], rescueCopies: [
    { place: "archive-rescue-2026", date: "2026-01-02" }, { place: "memcore.db.corrupt-1740000000000" },
  ] };
  await forgetNote("Owner's dog: Rex");
  const said = card()?.querySelector('[role="status"]')?.textContent;
  expect(said, "H130-card").toContain("A safety copy of your chats from 2026-01-02 may still have these words. It is in archive-rescue-2026. Delete that folder yourself when you no longer need it.");
  expect(said).toContain("This file may be the only copy of some notes: memcore.db.corrupt-1740000000000.");
  expect(said).toContain("Not fully forgotten yet");
});

// H130w (SEAN-YES :34179, Sean 12-17 12:39Z): the Forget result that lists a safety copy shows Sean's two lines byte-exact, quoted here from
// the board with <date>/<place> filled, never read back from en.json; both Forget actions of the card (notes-forget and lines-forget) are drawn.
const SEAN_FOLDER = "A safety copy of your chats from 2026-01-02 may still have these words. It is in archive-rescue-2026. Delete that folder yourself when you no longer need it.";
const SEAN_FILE = "This file may be the only copy of some notes: memcore.db.corrupt-1740000000000.";
it("H130w the Forget result lists each safety copy with Sean's exact line, one line per copy (notes-forget and lines-forget)", async () => {
  const line = { id: "m-rex", threadId: "t-said" };
  forgetAnswer = { stored: false, pending: ["rescue-copy"], rescueCopies: [{ place: "archive-rescue-2026", date: "2026-01-02" }, { place: "memcore.db.corrupt-1740000000000" }],
    also: [{ ...line, text: "His name is Rex." }] };
  await forgetNote("Owner's dog: Rex");
  const lines = () => (card()?.querySelector('[role="status"]')?.textContent ?? "").split("\n").slice(1);
  const notes = lines();
  await act(async () => card()!.querySelector<HTMLInputElement>('[data-testid="memory-notes-also"] input[type=checkbox]')!.click());
  await press("Forget these too");
  await settle();
  expect({ notes, linesForget: lines() }, "H130w").toEqual({ notes: [SEAN_FOLDER, SEAN_FILE], linesForget: [SEAN_FOLDER, SEAN_FILE] });
});

it("H130-also a pending safety copy leaves the other recallable lines and their Forget action available", async () => {
  const line = { id: "m-rex", threadId: "t-said" };
  forgetAnswer = { stored: false, pending: ["rescue-copy"], rescueCopies: [{ place: "memcore.db.corrupt-1740000000000" }],
    also: [{ ...line, text: "His name is Rex." }] };
  await forgetNote("Owner's dog: Rex");
  expect(card()?.querySelector('[role="status"]')?.textContent).not.toBe("Memory forgotten. Recalled information that depends on it has been cleared.");
  const listed = also(), warning = card()?.textContent?.includes("memcore.db.corrupt-1740000000000");
  await act(async () => card()!.querySelector<HTMLInputElement>('[data-testid="memory-notes-also"] input[type=checkbox]')!.click());
  await press("Forget these too");
  await settle();
  expect({ listed, warning, stillPending: card()?.textContent?.includes("memcore.db.corrupt-1740000000000"), sent: sent.filter(body => body.action === "lines-forget"), after: also() }, "H130-also")
    .toEqual({ listed: ["Also remembered: His name is Rex."], warning: true, stillPending: true, sent: [{ action: "lines-forget", lines: [line] }], after: [] });
});

it.each(["en","de","es","fr","hi","ja","pt-br","zh"])("Notebook status in %s", async locale => {
  try {
    expect(await setLocale(locale)).toBe(locale);
    forgetAnswer = { stored: true, done: false, pending: ["engine-sessions"] };
    const text = NOTES[0]!.text;
    await forgetNote(text, t("memoryNotes.forgetLabel", { text }), t("memoryNotes.forgetConfirm"));
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
  } finally { await setLocale("en"); }
});

it("A finished session needs no open chat hint", async () => {
  forgetAnswer = { stored: true, done: true, pending: [] };
  await forgetNote("Owner's dog: Rex");
  expect(card()?.querySelector('[role="status"]')?.textContent).toBe("Memory forgotten. Recalled information that depends on it has been cleared.");
});

it("3A12 Settings forgets only checked lines and keeps the open chat pending after step two", async () => {
  const match = { id: "second", threadId: "another" };
  forgetAnswer = { stored: true, done: true, pending: [], also: [
    { id: "first", threadId: "one", text: "Keep this." }, { ...match, text: "Remove this." },
  ] };
  await forgetNote(NOTES[0]!.text);
  const boxes = [...card()!.querySelectorAll<HTMLInputElement>('[data-testid="memory-notes-also"] input[type=checkbox]')];
  expect([boxes.map(box => box.checked), button("Forget these too")?.disabled]).toEqual([[false, false], true]);
  await act(async () => boxes[1]!.click());
  await press("Forget these too");
  await settle();
  expect(sent.filter(body => body.action === "lines-forget")).toEqual([{ action: "lines-forget", lines: [match] }]);
  expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
});

it("notebook notice 2", async () => {
  forgetAnswer = { stored: true, done: false, pending: ["engine-sessions"], derivedCleanup: "pending" };
  await forgetNote(NOTES[0]!.text);
  expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
});

it.each([
  { stored: true, done: false, pending: [] },
  { stored: true, done: true, pending: [], derivedCleanup: "failed" },
  { stored: false, done: true, pending: [] },
])("notebook notice 3 %#", async answer => {
  forgetAnswer = answer;
  await forgetNote(NOTES[0]!.text);
  expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
});

it.each([
  { stored: true, done: false },
  { stored: true, done: true, pending: ["notebook"] },
  { stored: true, done: true, derivedCleanup: "failed" },
])("notebook notice 4 %#", async answer => {
  forgetAnswer = { stored: true, done: true, pending: [], also: [{ id: "one", threadId: "garden", text: "The fern is green." }] };
  linesAnswer = answer;
  try {
    await forgetNote(NOTES[0]!.text);
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memoryReview.forgotten"));
    await act(async () => card()!.querySelector<HTMLInputElement>('[data-testid="memory-notes-also"] input[type=checkbox]')!.click());
    await press("Forget these too");
    await settle();
    expect(sent.some(body => body.action === "lines-forget")).toBe(true);
    expect(card()?.querySelector('[role="status"]')?.textContent).toBe(t("memorySettings.forgetHeld.title"));
  } finally { linesAnswer = undefined; }
});

it("FS7 Settings saved notes offer notebook matches without changing any on close", async () => {
  const restore = installDOMHarness(); onTestFinished(restore);
  forgetAnswer = { notes: 1, stored: true, pending: [], similar: [{ id: "one", text: "Sorrelfen31 opens the gate.", kind: "notebook", place: "Ada's notebook" }] };
  await forgetNote("Gate code sorrelfen31");
  expect(button("Forget these 0 too")?.hasAttribute("disabled")).toBe(true);
  await press("Keep them");
  expect(button("Forget these 0 too")).toBeUndefined();
  expect(sent.map(body => body.action)).not.toContain("forget-similar");
});

it("Settings keeps the matching chat optional after a notebook confirmation", async () => {
  const restore = installDOMHarness(); onTestFinished(restore);
  forgetAnswer = { notes: 1, stored: true, pending: [], also: [{ id: "chat", threadId: "task", text: "The gate is blue." }],
    similar: [{ id: "one", text: "A second note.", kind: "notebook", place: "Ada's notebook" }] };
  await forgetNote("Gate code sorrelfen31");
  await act(async () => card()!.querySelector<HTMLInputElement>(".forget-similar input")!.click());
  await press("Forget this 1 too"); await settle();
  expect(sent.filter(body => body.action === "forget-similar")).toEqual([{ action: "forget-similar", ids: ["one"] }]);
  expect(also()).toEqual([expect.stringContaining("The gate is blue.")]);
  expect(card()!.querySelector<HTMLInputElement>('[data-testid="memory-notes-also"] input')!.checked).toBe(false);
  expect(sent.map(body => body.action)).not.toContain("lines-forget");
});
