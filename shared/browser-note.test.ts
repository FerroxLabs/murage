// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN browser-1028 1.5: the lines Murage writes about a browser step. "Attached" is said only from what the page holds.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BROWSER_NOTE_ENGLISH, browserNoteActivityName, browserNoteDisplayName, readBrowserNote, sameBrowserNote, uploadCardTitle, uploadFacts, type BrowserNote, type UploadFacts } from "./browser-note";
import { exportSpeakers } from "../server/thread-export";
import { searchRowRendered } from "../server/search-rendered";
import { groupTranscript } from "../src/lib/activity-runs";

const upload = (facts: Partial<UploadFacts>): BrowserNote => ({ kind: "upload", asked: ["invoice-1.pdf"], held: [], ...facts });
const row = (note: BrowserNote, botId?: string) => ({ murageLine: true, tool: { name: browserNoteActivityName(note) }, ...(botId ? { from: { botId } } : {}) });
const said = (note: BrowserNote) => browserNoteDisplayName(row(note), "Sable");
const two = ["invoice-1.pdf", "invoice-2.pdf"];

describe("the upload result (U2, U3)", () => {
  it.each([
    ["all", upload({ site: "shop.example", asked: two, held: two }), "Attached to shop.example: invoice-1.pdf, invoice-2.pdf"],
    ["some", upload({ site: "shop.example", asked: two, held: ["invoice-1.pdf"] }), "Attached 1 of 2 to shop.example: invoice-1.pdf. Not attached: invoice-2.pdf."],
    ["outside", upload({ asked: ["invoice-2.pdf"], code: "outside" }), "Not attached: invoice-2.pdf is outside the folders Sable may use."],
    ["not a file", upload({ code: "not_file" }), "Not attached: that is not a file."],
    ["Murage's own", upload({ code: "murage" }), "Murage's own data, keys and sign-in files are never attached."],
    ["the extension", upload({ code: "extension" }), "I can't attach files through the Chrome extension yet. Attach them on the page yourself, or switch me to My Chrome in my Browser tab."],
  ] as const)("%s", (_, note, words) => { expect(said(note)).toBe(words); });
  it.each([
    ["no site", upload({ held: ["invoice-1.pdf"] })], ["the page emptied the field", upload({ site: "shop.example" })],
    ["the page holds something else", upload({ site: "shop.example", held: ["other.pdf"] })], ["one name more than asked", upload({ site: "shop.example", held: two })],
    ["a reason only the bot can act on", upload({ code: "other" })],
  ] as const)("%s: nothing is claimed", (_, note) => { expect(said(note)).toBeUndefined(); });
  it("the same name twice counts twice", () => { expect(said(upload({ site: "a.example", asked: ["a.pdf", "a.pdf"], held: ["a.pdf"] }))).toBe("Attached 1 of 2 to a.example: a.pdf. Not attached: a.pdf."); });
});

it("a note survives the row and nothing else reads as one; a name cannot break the line", () => {
  expect(readBrowserNote(row({ kind: "screen" }))).toEqual({ kind: "screen" });
  expect(readBrowserNote({ tool: { name: browserNoteActivityName({ kind: "screen" }) } }), "a command named like it, run by an engine").toBeUndefined();
  expect(said(upload({ site: "shop.example", asked: ["a\nb.pdf"], held: ["a\nb.pdf"] }))).toBe("Attached to shop.example: a b.pdf");
  for (const name of ["browser note: {", "browser note: null", 'browser note: {"kind":"upload","asked":[1],"held":[]}', "mcp__browser__agent_browser_upload", ""]) expect(readBrowserNote({ murageLine: true, tool: { name } })).toBeUndefined();
  expect(readBrowserNote(undefined)).toBeUndefined();
});

it("the English here is the English of the pack", () => {
  const pack = JSON.parse(readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8"));
  for (const [key, text] of Object.entries(BROWSER_NOTE_ENGLISH)) expect(pack[key], key).toBe(text);
});

it("the line stays with Tool calls off, is found by search and reads as a sentence in the export", () => {
  const row = { id: "n", role: "bot", kind: "activity", at: 1, murageLine: true, tool: { name: browserNoteActivityName({ kind: "screen" }), ok: true } } as any;
  expect(searchRowRendered(row, false)).toBe(true);
  expect(exportSpeakers("Owner", "Sable").activityLine(row, "Sable")).toBe(`> ${BROWSER_NOTE_ENGLISH["browser.screen.takeover"]}`);
  const step = (id: string) => ({ id, role: "bot", kind: "activity", at: 0, tool: { name: "Bash", ok: true } });
  const first = [step("a"), step("b")], last = [step("c"), step("d")];
  expect(groupTranscript([...first, row, ...last])).toMatchObject([
    { kind: "steps", messages: first },
    { kind: "message", message: row },
    { kind: "steps", messages: last },
  ]);
});

it("the owner's card for an upload names the files and the site (U1)", () => {
  expect(uploadCardTitle("Sable", two, "shop.example")).toBe("Sable wants to attach 2 files to shop.example: invoice-1.pdf, invoice-2.pdf");
  expect(uploadCardTitle("Sable", ["cv.pdf"], "jobs.example")).toBe("Sable wants to attach a file to jobs.example: cv.pdf");
});
it("in a room each bot says it for itself, once", () => {
  expect(sameBrowserNote(row({ kind: "screen" }, "a"), row({ kind: "screen" }, "a"), "Sable")).toBe(true);
  expect(sameBrowserNote(row({ kind: "screen" }, "a"), row({ kind: "screen" }, "b"), "Sable")).toBe(false);
  expect(sameBrowserNote(row({ kind: "screen" }), row({ kind: "screen_never" }), "Sable")).toBe(false);
});
it("a file the page swapped or shrank under the same name is not called attached", () => {
  const photo = { name: "photo.jpg", size: 900 }, cv = { name: "cv.pdf", size: 10 };
  expect(uploadFacts("shop.example", [photo, cv], [photo, cv])).toEqual({ site: "shop.example", asked: ["photo.jpg", "cv.pdf"], held: ["photo.jpg", "cv.pdf"] });
  expect(uploadFacts("shop.example", [photo, cv], [cv])?.held).toEqual(["cv.pdf"]);
  expect(uploadFacts("shop.example", [photo], [{ name: "photo.jpg", size: 0 }])).toBeUndefined();
});
