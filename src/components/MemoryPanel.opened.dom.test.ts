// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory panel M5 (design memory-files-2, 2.3 to 2.7): a memory opened in place, Forget and Change doing exactly what their words say.
// The real workspace pane; the server's answers follow server/memory/settings.ts and authority.ts.
import { installDOMHarness } from "@/testing/dom-harness";
import { t } from "@/lib/i18n";
import { act } from "react";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkReloadedText, draftCases, leavePrevented, tryDraftSave } from "@/testing/memory-drafts";

vi.mock("@/state/store", () => (globalThis as any).panelStore);
import { button, dispatched, host, key, open, press, refusal, reset, row, rowIds, search, sent, server, settled, status, text, type, unmount, wait } from "./memory-panel/panel-fixture";

const quote = { sourceId: "s1", revision: 1, startByte: 0, endByte: 9, hash: "h", speaker: "owner", who: "you", text: "Good. Remember that they pay 14 days after the invoice date.", at: Date.now() - 120_000 };
/** What the server holds: versions of one memory, newest last. */
let versions: Array<Record<string, any>> = [];
let extra: Record<string, unknown> = {};
const holds = (...next: Array<Record<string, unknown>>) => { versions = next.map((over, index) => row("a", { version: index + 1, text: "Harbor & Pine pay 14 days after the invoice date.", ...over })); };
const conflict = () => { throw refusal(400, "MEMORY_VERSION_CONFLICT"); };
beforeEach(() => {
  vi.resetModules(); reset(); extra = {}; holds({});
  server.on.list = body => ({ records: body.kinds ? [] : [...versions].reverse().filter(item => item.state !== "superseded" && item.state !== "deleted").slice(0, 1), scopeIds: null });
  server.on.inspect = body => {
    const record = versions.find(item => item.version === body.version);
    if (!record) throw refusal(400, "MEMORY_NOT_FOUND");
    if (record.state === "deleted") return { record: { ...record, text: "" }, evidence: [], earlier: [], lineage: [], correction: null };
    return { record, evidence: [quote], earlier: versions.filter(item => item.version < record.version && item.state === "superseded").map(item => ({ version: item.version, text: item.text, replacedAt: Date.now() })), lineage: [], correction: null, ...extra };
  };
  server.on.correct = body => {
    const newest = versions.at(-1)!;
    if (newest.version !== body.version) conflict();
    if (newest.state === "archived") throw refusal(400, "Restore this memory before editing it.");
    versions = [...versions.slice(0, -1), { ...newest, state: "superseded" }, { ...newest, version: newest.version + 1, text: body.text }];
    return { record: versions.at(-1) };
  };
  server.on.forget = () => { versions = versions.map(item => ({ ...item, state: "deleted", text: "" })); return { status: "excluded", derivedCleanup: "complete" }; };
});
afterEach(unmount);
const openMemory = async () => { await open(); await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait(); };
const box = () => host.querySelector("textarea")!;
const dialog = () => host.querySelector('[role="alertdialog"]')!;
const noAnswer = () => { throw new TypeError("Failed to fetch"); };

describe("M5: an opened memory", () => {
  it("shows its words, when it was kept, who said it and when, earlier versions and where it is kept, and gives the focus back to its row", async () => {
    holds({ state: "superseded", text: "Harbor & Pine pay 7 days after." }, {});
    await openMemory();
    expect(document.activeElement?.textContent).toBe("Harbor & Pine pay 14 days after the invoice date.");
    expect(text()).toContain("Kept 2 min ago"); expect(text()).toContain(`“${quote.text}”`); expect(text()).toMatch(/You · today \d\d:\d\d/);
    expect(text()).toContain("Sable reads pinned memories first. If they don't all fit in a reply, the last ones are left out.");
    await press("Earlier versions · 1"); expect(text()).toContain("Harbor & Pine pay 7 days after.");
    expect(button("Where it is kept · Sable's own memory")).toBeTruthy();
    await key(document.activeElement!, "Escape"); await wait(40);
    expect((document.activeElement as HTMLElement).dataset.memoryRow).toBe("a:2");
  });
  it("leaves out where it is kept when the server gives no name for it, and says when only part is shown", async () => {
    holds({ scopeId: "unknown" }); extra = { incomplete: true };
    await openMemory();
    expect(text()).not.toContain("Where it is kept"); expect(text()).toContain("Only part of this memory's sources and history is shown.");
  });
  it("a forgotten memory shows no words and no buttons; one kept in Continuity says so and has none either", async () => {
    server.on.list = () => ({ records: [row("a", { state: "deleted", text: "" })], scopeIds: null }); holds({ state: "deleted" });
    await openMemory(); expect(text()).toContain("Forgotten. Its words are gone."); expect(button("Forget")).toBeUndefined(); expect(button("Change")).toBeUndefined();
    await unmount(); holds({ kind: "commitment" }); server.on.list = () => ({ records: versions, scopeIds: null });
    await openMemory(); expect(text()).toContain("Managed in Continuity"); expect(button("Forget")).toBeUndefined();
  });
});

describe("M5: Forget", () => {
  it("asks once with the focus on Cancel; Escape and Cancel send nothing", async () => {
    await openMemory(); await press("Forget");
    expect(dialog().textContent).toContain("Forget this?Sable stops using it from the next reply and it leaves Sable's notebook. Your chats are not changed. This can't be taken back.");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await key(document.activeElement!, "Escape"); expect(dialog()).toBeNull(); expect(document.activeElement?.textContent).toBe("Forget");
    await press("Forget"); await press("Cancel"); expect(sent("forget")).toEqual([]);
  });
  it("sends the version on screen as the one that must still be the newest, waits for the answer, then says Forgotten.", async () => {
    let answer = () => undefined as void; const real = server.on.forget!;
    server.on.forget = body => new Promise(resolve => { answer = () => resolve(real(body)); });
    await openMemory(); await press("Forget"); await press("Forget it");
    expect(sent("forget")).toEqual([{ action: "forget", kind: "record", id: "a", revision: 1, expectedHead: { state: "record", recordId: "a", version: 1 } }]);
    expect(button("Forgetting...")).toHaveProperty("disabled", true); expect(text()).not.toContain("Forgotten.");
    answer(); await settled();
    expect(text()).toContain("Forgotten."); expect(rowIds()).toEqual([]); expect(button("Undo")).toBeUndefined();
  });
  it("a working note without family metadata sends the record fence and never an unfenced Forget", async () => {
    holds({ kind: "checkpoint" }); window.sessionStorage.setItem("murage-memory-all-details", "1");
    await openMemory(); await press("Forget"); expect(dialog().textContent).toContain("Forget this working note and every earlier version of it?");
    await press("Forget it"); expect(sent("forget")).toEqual([{ action: "forget", kind: "record", id: "a", revision: 1, expectedHead: { state: "record", recordId: "a", version: 1 } }]);
  });
  it("clean-up still running stays said until the status no longer lists it", async () => {
    server.status = status({ deletion: { pending: 1 } });
    const real = server.on.forget!; server.on.forget = body => ({ ...(real(body) as object), derivedCleanup: "pending" });
    await openMemory(); await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("Forgotten. Sable no longer uses it. Murage is still clearing it from Sable's notebook.");
    server.status = status(); await press("Reload and help"); await press("Reload"); await settled();
    expect(text()).not.toContain("still clearing"); expect(text()).toContain("Forgotten.");
  });
  const FLUX_OPEN = "Flux has not confirmed every delete yet";
  /** The server's answer about this one memory: its own copy at Flux is still there. */
  const copyAtFlux = () => { const inspect = server.on.inspect!; server.on.inspect = body => ({ ...(inspect(body) as object), fluxOpen: true }); };
  it("clean-up here is named before the copy at Flux, and the end of the first is not the end of the Forget", async () => {
    server.status = status({ deletion: { pending: 1 } }); copyAtFlux();
    const real = server.on.forget!; server.on.forget = body => ({ ...(real(body) as object), derivedCleanup: "pending", fluxOpen: true });
    await openMemory(); await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("Murage is still clearing it from Sable's notebook."); expect(text()).not.toContain(FLUX_OPEN);
    server.status = status(); await press("Reload and help"); await press("Reload"); await settled();
    expect(text()).toContain(FLUX_OPEN); expect(text()).not.toContain("Forgotten.");
  });
  it.each([true, false])("a lost Forget answer, then Check again: finished only when this memory's own copy at Flux is gone (still there: %s)", async there => {
    // another delete is open with a key that was replaced: the status always says so
    server.status = status({ fluxOpen: true });
    await openMemory(); const real = server.on.forget!, inspect = server.on.inspect!;
    server.on.forget = body => { real(body); return noAnswer(); }; server.on.inspect = noAnswer;
    await press("Forget"); await press("Forget it"); await settled();
    server.on.inspect = inspect; if (there) copyAtFlux();
    await press("Check again"); await settled();
    server.status = status({ fluxOpen: true }); await press("Reload and help"); await press("Reload"); await settled();
    expect(text()).not.toContain("still clearing");
    expect({ open: text().includes(FLUX_OPEN), said: text().includes("Forgotten.") }).toEqual({ open: there, said: !there });
  });
  it("changed meanwhile: nothing is forgotten and the new version is on screen", async () => {
    await openMemory(); holds({ state: "superseded" }, { text: "Harbor & Pine pay 30 days after." });
    server.on.forget = () => { throw refusal(409, "MEMORY_CHANGED"); };
    await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("This memory changed since you opened it. Look at it again, then forget it."); expect(text()).toContain("Harbor & Pine pay 30 days after.");
    expect(versions.at(-1)!.state).toBe("active");
  });
  it("no answer and no way to look: says it may or may not be forgotten, never that nothing changed; Check again finds the truth", async () => {
    await openMemory(); const inspect = server.on.inspect!, real = server.on.forget!;
    server.on.forget = body => { real(body); return noAnswer(); }; server.on.inspect = noAnswer; // the server commits, then the line is cut
    await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("Murage didn't hear backThis memory may or may not be forgotten. Check again before you rely on it."); expect(text()).not.toMatch(/nothing (was|has been) changed/i);
    server.on.inspect = inspect; await press("Check again"); await settled();
    expect(text()).toContain("Forgotten."); expect(rowIds()).toEqual([]);
  });
  it("no answer but still there: says it was not forgotten", async () => {
    await openMemory(); server.on.forget = noAnswer; await press("Forget"); await press("Forget it"); await settled();
    expect(text()).toContain("This memory is still here. It was not forgotten."); expect(button("Forget")).toBeTruthy();
  });
  it("a notebook that could not be cleaned shows the block with Try again", async () => {
    const real = server.on.forget!; await openMemory();
    server.on.forget = body => { real(body); server.status = status({ forget: { all: false, bots: [{ id: "sable", name: "Sable", part: "notebook" }] } }); throw refusal(503, "MEMORY_NOTEBOOK_NOT_CLEANED"); };
    await press("Forget"); await press("Forget it"); await settled();
    expect(host.querySelector('section[role="alert"]')?.textContent).toContain("Sable"); expect(rowIds()).toEqual([]);
  });
});

for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
  it(`IME Escape leaves the memory search intact ${JSON.stringify(composition)}`, async () => {
    await open();
    await type(search(), "draft");
    await key(search(), "Escape", composition);
    expect(search().value).toBe("draft");
    await key(search(), "Escape");
    expect(search().value).toBe("");
  });
  it(`IME Escape keeps the opened memory editor ${JSON.stringify(composition)}`, async () => {
    await openMemory(); await press("Change");
    const editor = box();
    await key(editor, "Escape", composition);
    expect(box() === editor).toBe(true);
    await key(editor, "Escape");
    expect(box()).toBeNull();
  });
}

describe("M5: Change", () => {
  const change = async (words: string) => { await press("Change"); await type(box(), words); };
  it("keeps the words read only while saving; only the accepted answer replaces the sentence, the old words go under Earlier versions", async () => {
    let answer = () => undefined as void; const real = server.on.correct!;
    server.on.correct = body => new Promise(resolve => { answer = () => resolve(real(body)); });
    await openMemory(); await change("They pay 30 days after."); await press("Save");
    expect(box().readOnly).toBe(true); expect(box().value).toBe("They pay 30 days after."); expect(button("Saving...")).toBeTruthy();
    answer(); await settled();
    expect(sent("correct")).toEqual([{ action: "correct", id: "a", version: 1, text: "They pay 30 days after." }]);
    expect(host.querySelector('[data-testid="memory-record-text"]')?.textContent).toBe("They pay 30 days after."); expect(button("Earlier versions · 1")).toBeTruthy(); expect(button("Undo")).toBeUndefined();
  });
  it("not saved: the words stay, Try again reads the memory first and then saves", async () => {
    const real = server.on.correct!; server.on.correct = () => { throw refusal(500, "x"); };
    await openMemory(); await change("New words."); await press("Save"); await settled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Not saved. Your words are still here and Sable still uses the old ones."); expect(box().value).toBe("New words.");
    server.on.correct = real; await press("Try again"); await settled(); expect(versions.at(-1)!.text).toBe("New words."); expect(box()).toBeNull();
  });
  it("saved but the answer was lost: found again, never saved twice", async () => {
    const real = server.on.correct!, inspect = server.on.inspect!;
    server.on.correct = body => { real(body); return noAnswer(); };
    await openMemory(); await change("New words."); server.on.inspect = noAnswer; await press("Save"); await settled();
    expect(text()).toContain("it can't say whether this was saved. Your words are still here."); expect(box().value).toBe("New words.");
    server.on.inspect = inspect; await press("Try again"); await settled();
    expect(versions).toHaveLength(2); expect(sent("correct")).toHaveLength(1); expect(text()).toContain("Saved. The old words are under Earlier versions.");
  });
  it("changed in another window: nothing is overwritten, the new version is shown, only Reload starts a fresh edit", async () => {
    await openMemory(); await change("My words."); holds({ state: "superseded" }, { text: "Their words." });
    await press("Save"); await settled();
    expect(text()).toContain("This changed while you were looking.");
    expect(text()).toContain("Their words.");
    expect([box().value, box().readOnly, button("Try again")]).toEqual(["My words.", true, undefined]);
    await press("Reload"); expect(box().value).toBe("Their words.");
    expect(sent("correct").map(body => [body.version, body.text])).toEqual([[1, "My words."]]);
    await checkReloadedText(host, "My words.");
    await type(box(), "My words."); await press("Save"); await settled();
    expect(sent("correct").map(body => [body.version, body.text])).toEqual([[1, "My words."], [2, "My words."]]); expect(versions.map(item => item.text)).toContain("Their words.");
  });
  it("pinned and too long, or put away meanwhile: says which, the words stay", async () => {
    await openMemory(); await change("Long words."); const real = server.on.correct!;
    server.on.correct = () => { throw refusal(400, "MEMORY_PIN_BUDGET: 900/800"); };
    await press("Save"); await settled(); expect(text()).toContain("The new words are too long to stay pinned. Shorten them, or unpin first."); expect(box().value).toBe("Long words.");
    server.on.correct = real; versions[0]!.state = "archived"; await press("Try again"); await settled();
    expect(text()).toContain("so it can't be changed. Your words are still here."); expect(box().value).toBe("Long words."); expect(button("Try again")).toBeUndefined();
  });
  it("words typed and not saved are still there after leaving the memory", async () => {
    await openMemory(); await change("Half a thought"); await press("Back to everything Sable knows"); await wait(40);
    await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait();
    expect(box().value).toBe("Half a thought"); await press("Cancel"); await press("Change"); expect(box().value).toContain("14 days");
  });
  it("a put away memory says why Change and Pin are off, and can be used again", async () => {
    holds({ state: "archived" }); server.on.list = () => ({ records: versions, scopeIds: null });
    server.on["restore-archive"] = () => { versions[0]!.state = "active"; return {}; };
    await openMemory(); expect(button("Change")).toHaveProperty("disabled", true); expect(button("Pin")).toHaveProperty("disabled", true); expect(text()).toContain("This is put away, so it can't be changed or pinned.");
    await press("More"); await press("Use again"); await settled(); expect(button("Change")).toHaveProperty("disabled", false);
  });
});

describe("M5: Pin and the dots", () => {
  it("Pin shows only once accepted; no room says so and offers the pinned ones", async () => {
    server.on.pin = body => { versions[0]!.ownerPinned = body.pinned; return {}; };
    await openMemory(); await press("Pin"); expect(sent("pin")).toEqual([{ action: "pin", id: "a", version: 1, pinned: true }]); expect(button("Unpin")).toBeTruthy();
    await press("Unpin"); server.on.pin = () => { throw refusal(400, "MEMORY_PIN_BUDGET: 900/800"); };
    await press("Pin"); await settled(); expect(button("Unpin")).toBeUndefined(); expect(text()).toContain("There is no room for another pin");
    await press("Show pinned"); expect(rowIds()).toEqual(["a"]);
  });
  it("Share a copy names every audience but its own and sends today's request for the chosen one", async () => {
    server.on.promote = () => ({});
    await openMemory(); await press("More"); await press(button("Share a copy")?.textContent ?? [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.startsWith("Share a copy"))!.textContent!);
    expect(button("Sable")).toBeUndefined(); expect(button("Share a copy")).toHaveProperty("disabled", true);
    await press("Moss"); expect(text()).toContain("This makes a copy for Moss. The one here stays as it is."); await press("Share a copy"); await settled();
    expect(sent("promote")).toEqual([{ action: "promote", id: "a", version: 1, scopeId: "scope-moss" }]);
  });
  it("a bot that may not read it says so when asked to turn it into a skill", async () => {
    server.on["review-as-skill"] = () => { throw refusal(400, "MEMORY_SKILL_AUDIENCE_DENIED"); };
    await openMemory(); await press("More"); await press([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.startsWith("Turn into a skill"))!.textContent!);
    await press("Moss"); await press("Turn into a skill"); await settled();
    expect(sent("review-as-skill")).toEqual([{ action: "review-as-skill", id: "a", version: 1, botId: "moss" }]); expect(text()).toContain("Moss can't read this memory");
  });
  it("a waiting correction of a pinned memory is kept only with a choice for the pin", async () => {
    holds({ state: "candidate" }); server.on.list = () => ({ records: versions, scopeIds: null }); server.on.approve = () => { versions[0]!.state = "active"; return {}; };
    extra = { correction: { status: "current", target: { id: "old", version: 1, text: "Old words", state: "active", ownerPinned: true, scopeId: "scope-sable" } } };
    await openMemory(); expect(text()).toContain('Was: "Old words"'); expect(button("Keep")).toHaveProperty("disabled", true);
    await act(async () => host.querySelector<HTMLInputElement>('input[value="unpin"]')!.click()); await press("Keep");
    expect(sent("approve")).toEqual([{ action: "approve", id: "a", version: 1, correctionPin: "unpin" }]);
  });
});

it("a confirmed Forget removes the words while the next list is still on its way", async () => {
  await openMemory();
  server.on.list = () => new Promise(() => {});
  await press("Forget"); await press("Forget it"); await settled();
  expect(rowIds()).toEqual([]);
  expect(text()).not.toContain("Harbor & Pine");
});

it("an unanswered Forget can be checked after closing and reopening the panel", async () => {
  await openMemory(); const inspect = server.on.inspect!, surfaceFetch = globalThis.fetch;
  server.on.forget = noAnswer; server.on.inspect = noAnswer;
  await press("Forget"); await press("Forget it"); await settled();
  await unmount(); vi.resetModules(); vi.stubGlobal("fetch", surfaceFetch); await open(); await settled();
  expect(text()).toContain("This memory may or may not be forgotten.");
  expect(JSON.parse(localStorage.getItem("murage.memory.check.sable")!)).toEqual([{ id: "a", version: 1 }]);
  server.on.inspect = inspect;
  await press("Check again"); await settled();
  expect(text()).toContain("This memory is still here.");
  expect(sent("forget")).toHaveLength(1);
  expect(localStorage.getItem("murage.memory.check.sable")).toBeNull();
});

it("A2 sends the inspected checkpoint family head with the version shown", async () => {
  const expectedHead = { state: "active", familyId: "family", recordId: "a", version: 1 };
  extra = { expectedHead }; holds({ kind: "checkpoint" }); sessionStorage.setItem("murage-memory-all-details", "1");
  await openMemory(); await press("Forget"); await press("Forget it");
  expect(sent("forget")).toEqual([{ action: "forget", kind: "record", id: "a", revision: 1, expectedHead }]);
});
it("A8 lost candidate approval reads back the shown version", async () => {
  holds({ state: "candidate" });
  server.on.approve = () => { holds({ state: "active" }); noAnswer(); };
  await openMemory(); await press("Keep"); await settled();
  expect([sent("inspect").length, !!button("Keep"), text().includes("Kept."), /nothing has been changed/i.test(text())]).toEqual([2, false, true, false]);
});

it("A1 failed notebook cleanup remains reachable even before status answers", async () => {
  const real = server.on.forget!;
  await openMemory();
  server.on.forget = body => { real(body); server.status = new Error("offline"); throw refusal(503, "MEMORY_NOTEBOOK_NOT_CLEANED"); };
  await press("Forget"); await press("Forget it");
  expect([rowIds(), !!button("Try again"), text().includes("A forget isn't finished")]).toEqual([[], true, true]);
  server.on["forget-retry"] = () => { const forget = { finished: true, bots: [], pending: [] }; server.status = status({ forget }); return { forget }; };
  await press("Try again"); expect(text()).toContain("Forget finished.");
});

it("a stalled clean-up that ends while Flux is unavailable is not finished", async () => {
  const real = server.on.forget!;
  await openMemory();
  server.on.forget = body => { real(body); server.status = new Error("offline"); throw refusal(503, "MEMORY_NOTEBOOK_NOT_CLEANED"); };
  await press("Forget"); await press("Forget it");
  server.on["forget-retry"] = () => { const forget = { finished: true, bots: [], pending: [] }; server.status = status({ forget, fluxOpen: true }); return { forget, fluxOpen: true }; };
  await press("Try again"); await settled();
  expect({ open: text().includes("Flux has not confirmed every delete yet"), said: /Forget finished|Forgotten\./.test(text()) }).toEqual({ open: true, said: false });
});

it("an unreadable approval cannot promise nothing changed", async () => {
  holds({ state: "candidate" }); await openMemory();
  server.on.approve = server.on.inspect = noAnswer;
  await press("Keep");
  expect(text()).toContain("Murage didn't hear back.");
  expect(text()).not.toMatch(/nothing (was|has been) changed/i);
});

it("R3 refused detail Keep explains why", async () => {
  holds({ state: "candidate" });
  server.on.approve = () => { throw refusal(409, "MEMORY_PIN_BUDGET"); };
  await openMemory(); await press("Keep"); await settled();
  expect(text()).toContain("Unpin or shorten");
});

it("R4 erased original cannot be retried against its clean successor", async () => {
  holds({ text: "Blue paper\nGreen ink" });
  await openMemory(); await press("Change"); await type(box(), "White paper\nGreen ink");
  holds({ state: "deleted", text: "" }, { text: "Blue paper" });
  await press("Save"); await settled();
  await act(async () => button("Try again")?.click());
  expect([sent("correct").length, box()?.value, text().includes("This changed while you were looking.")]).toEqual([1, undefined, true]);
});

it("R5 reopened detail keeps the opening version", async () => {
  await openMemory(); await press("Change"); await type(box(), "Old draft");
  await press("Back to everything Sable knows");
  holds({ state: "superseded" }, { text: "New words" });
  await press("Reload and help"); await press("Reload"); await settled();
  await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait();
  expect([box().value, text().includes("This changed while you were looking.")]).toEqual(["Old draft", false]);
  await press("Save"); await settled();
  expect([sent("correct")[0]?.version, box()?.value, text().includes("New words") && box()?.readOnly]).toEqual([1, "Old draft", true]);
});

it.each([true, false])("R5 refused Forget with successor %s", async successor => {
  sessionStorage.setItem("murage-memory-all-details", "1");
  holds({ text: "Blue paper\nGreen ink", assertion: "unverified-import" });
  await openMemory();
  holds({ state: "deleted", text: "" }, ...(successor ? [{ text: "Blue paper" }] : []));
  server.on.forget = () => { throw refusal(409, "MEMORY_CHANGED"); };
  await press("Forget"); await press("Forget it"); await settled();
  expect([sent("forget").length, text().includes("Forgotten."), text().includes("This memory changed"), host.querySelector('[data-testid="memory-record-text"]')?.textContent, text().includes("Green ink")]).toEqual([1, false, true, successor ? "Blue paper" : undefined, false]);
});

it.each([false, true])("R6 reopened detail with typing %s", async typed => {
  holds({ text: "Paper\nGreen ink" });
  await openMemory(); await press("Change");
  await type(box(), "Notes\nGreen ink");
  if (!typed) await type(box(), "Paper\nGreen ink");
  await press("Back to everything Sable knows");
  holds({ state: "deleted", text: "" }, { text: "Paper" });
  await press("Reload and help"); await press("Reload"); await settled();
  await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait();
  if (!typed) await press("Change");
  expect(box()?.value).toBe(typed ? "Notes\nGreen ink" : "Paper");
  if (typed) {
    await press("Save"); await settled();
    expect([box()?.value, box()?.readOnly, sent("correct")[0]?.version]).toEqual(["Notes\nGreen ink", true, 1]);
  }
});

it.each(draftCases)("R7 detail $path", async ({ original, draft, intermediate, current }) => {
  holds({ text: original });
  await openMemory(); await press("Change"); await type(box(), draft);
  if (intermediate) {
    holds({ state: "superseded", text: original }, { text: intermediate });
    await press("Save"); await settled();
  }
  await press("Back to everything Sable knows");
  holds({ state: "deleted" }, ...(intermediate ? [{ state: "deleted" }] : []), { text: current });
  await press("Reload and help"); await press("Reload"); await settled();
  await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait();
  const correct = server.on.correct!; server.on.correct = body => { if (body.version === 1) throw refusal(400, "MEMORY_NOT_FOUND"); return correct(body); };
  if (button("Change")) await press("Change");
  await tryDraftSave(host); await settled();
  expect([sent("correct").map(body => [body.version, body.text]), box()?.value, box()?.readOnly]).toEqual([[[1, draft]], draft, true]);
  expect(text()).toContain("This changed while you were looking.");
  await press("Reload");
  expect([box()?.value, box()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(host, draft);
  await type(box(), "New notes"); await press("Save"); await settled();
  expect(sent("correct")[1]).toMatchObject({ version: intermediate ? 3 : 2, text: "New notes" });
});

it("R8 Close after Reload never asks and keeps both versions, even after going back", async () => {
  await openMemory(); await press("Change"); await type(box(), "My words."); holds({ state: "superseded" }, { text: "Their words." });
  await press("Save"); await settled(); await press("Reload");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await press("Close");
    expect(confirm).not.toHaveBeenCalled();
    expect(dispatched.at(-1)).toMatchObject({ type: "workspacePane", action: { type: "setOpen", open: false } });
    await press("Back to everything Sable knows");
    await press("Close");
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLElement>("[data-memory-row]")!.click()); await wait();
    if (button("Change")) await press("Change");
    expect(box().value).toBe("Their words.");
    await checkReloadedText(host, "My words.");
    await press("Close");
    expect(confirm).not.toHaveBeenCalled();
    expect(sent("correct")).toHaveLength(1);
  } finally { confirm.mockRestore(); }
});

it("R8 a second conflict and a refused clipboard leave both drafts selectable", async () => {
  await openMemory(); await press("Change"); await type(box(), "First draft");
  holds({ state: "superseded" }, { text: "Second" });
  await press("Save"); await settled(); await press("Reload");
  await type(box(), "Second draft");
  holds({ state: "superseded" }, { state: "superseded" }, { text: "Third" });
  await press("Save"); await settled(); await press("Reload");
  const values = () => [...host.querySelectorAll("textarea")].map(field => field.value);
  expect(values()).toEqual(["Third", "Second draft", "First draft"]);
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("Denied")) } });
  await press("Copy my text");
  expect(text()).toContain("The words could not be copied.");
  await type(box(), "Fresh edit");
  await press("Discard my text");
  expect(values()).toEqual(["Fresh edit", "First draft"]);
  await press("Discard my text");
  expect(values()).toEqual(["Fresh edit"]);
  expect(leavePrevented()).toBe(false);
  expect(sent("correct").map(body => [body.version, body.text])).toEqual([[1, "First draft"], [2, "Second draft"]]);
});

it.each(["commitment", "relation", "self-trait"])("opens the owning bot's Memory settings for a %s", async kind => {
  holds({ kind, scopeId: "scope-moss" });
  await openMemory();
  const article = host.querySelector<HTMLElement>("[data-memory-detail-id]")!;
  expect(button("Memory settings", article)).toBeDefined();
  expect(button("Change", article)).toBeUndefined();
  expect(button("Forget", article)).toBeUndefined();
  await press("Memory settings", article);
  expect(dispatched).toContainEqual({ type: "toggleSettings", open: true, botId: "moss", intent: { section: "memory" } });
});

it("filtering the share choices clears a hidden destination and names the new one before sharing", async () => {
  await openMemory(); await press("More");
  await press([...host.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.startsWith("Share a copy"))!.textContent!);
  const search = host.querySelector<HTMLInputElement>('[role="menu"] input[type="search"]');
  expect(search).not.toBeNull();
  expect(document.activeElement === search).toBe(true);
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    await key(search!, "Escape", composition);
    expect(search!.isConnected).toBe(true);
  }
  await act(async () => { search!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(document.activeElement?.getAttribute("role")).toBe("menuitemradio");
  await press("Moss");
  await type(search!, "absent");
  expect(button("Moss")).toBeUndefined();
  expect(button("Share a copy")).toHaveProperty("disabled", true);
  await type(search!, "mOSS"); await press("Moss");
  expect(text()).toContain("This makes a copy for Moss. The one here stays as it is.");
  expect(sent("promote")).toEqual([]);
});

it("checks a lost change before reporting whether it was saved", async () => {
  await openMemory(); await press("Change"); await type(box(), "New words.");
  let resume!: () => void;
  const inspect = server.on.inspect!;
  server.on.correct = noAnswer;
  server.on.inspect = async body => { server.on.inspect = inspect; await new Promise<void>(resolve => { resume = resolve; }); return inspect(body); };
  await press("Save"); await settled();
  expect(text()).toContain("Checking…");
  expect(text()).not.toContain("Not saved.");
  await act(async () => resume()); await settled();
  expect(text()).toContain("Not saved. Your words are still here");
});

describe("Forget these too", () => {
  const offer = async (count: number, more = false) => {
    const restore = installDOMHarness(); onTestFinished(restore);
    const real = server.on.forget!;
    server.on.forget = body => ({ ...real(body) as object, similarMore: more, similar: Array.from({ length: count }, (_, n) => ({
      id: String(n), kind: n ? "notebook" : "project", place: n ? "Sable's notebook" : "Project Kitchen", text: "Pine delivery " + n,
    })) });
    await openMemory(); await press("Forget"); await press("Forget it"); await settled();
  };
  const ticks = () => [...host.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type=checkbox]')];
  const select = async (...indices: number[]) => {
    for (const [i, box] of ticks().entries()) if (box.checked !== indices.includes(i)) await act(async () => box.click());
  };
  it("FS4 starts empty, sends only selected ids and counts removals", async () => {
    server.on["forget-similar"] = body => ({ removed: body.ids });
    await offer(3);
    expect([ticks().map(box => box.checked), button("Forget these 0 too")?.hasAttribute("disabled")]).toEqual([[false, false, false], true]);
    expect(host.querySelector(".forget-similar h2")?.textContent).toBe("These lines may be about the same thing");
    expect(text()).toContain("You forgot “Harbor & Pine pay 14 days after the invoice date.” Tick the lines you want to forget.");
    expect(text()).toContain("Project Kitchen"); expect(text()).toContain("Sable's notebook");
    await select(0, 1, 2);
    expect(button("Forget these 3 too")?.hasAttribute("disabled")).toBe(false);
    await act(async () => ticks()[1].click()); await act(async () => ticks()[2].click());
    await press("Forget this 1 too");
    expect(sent("forget-similar")).toEqual([{ action: "forget-similar", ids: ["0"] }]);
    expect(text()).toContain("1 similar line was forgotten too.");
    expect(ticks()).toHaveLength(0);
  });
  it.each(["Keep them", "Close and keep them", "Escape"])("FS5 %s leaves all lines alone", async exit => {
    await offer(10, true);
    expect(text()).toContain("10 lines, 0 ticked");
    expect(host.querySelector(".fz-list")?.nextElementSibling?.textContent).toBe("More");
    const scrollBody = ticks()[0]?.closest("[data-box-body]");
    expect(scrollBody?.contains(ticks()[9]!)).toBe(true);
    expect(document.activeElement?.textContent).toBe("These lines may be about the same thing");
    expect(scrollBody?.contains(document.activeElement)).toBe(false);
    expect(scrollBody?.contains(button("Keep them") ?? null)).toBe(false);
    expect(scrollBody?.contains(button("Forget these 0 too") ?? null)).toBe(false);
    await select(0, 9);
    expect(text()).toContain("10 lines, 2 ticked");
    await press("Untick all");
    expect(button("Forget these 0 too")).toHaveProperty("disabled", true);
    if (exit === "Escape") await key(ticks()[0], "Escape"); else await press(exit);
    expect(text()).not.toContain("Pine delivery"); expect(sent("forget-similar")).toEqual([]);
  });
  it("S12 a line with a second copy is named as still there, without a tick", async () => {
    const restore = installDOMHarness(); onTestFinished(restore);
    const real = server.on.forget!, line = { id: "9", kind: "notebook", name: "Sable", place: "Sable's notebook", text: "Pine invoice 9" };
    server.on.forget = body => ({ ...real(body) as object, similarLeft: [line] });
    await openMemory(); await press("Forget"); await press("Forget it"); await settled();
    expect(ticks()).toHaveLength(0);
    expect(text()).toContain("1 is still there.Pine invoice 9 · Sable's notebook");
    expect(text()).not.toContain(t("memoryPanel.forget.done"));
  });
  it("S13 a line left behind stays named after the ticked ones are gone", async () => {
    const real = server.on.forget!, line = { id: "9", kind: "notebook", name: "Sable", place: "Sable's notebook", text: "Pine invoice 9" };
    server.on.forget = body => ({ ...real(body) as object, similarLeft: [line] });
    server.on["forget-similar"] = body => ({ removed: body.ids });
    await offer(1);
    await select(0);
    await press("Forget this 1 too");
    expect(text()).toContain("1 similar line was forgotten too.");
    expect(text()).toContain("1 is still there.Pine invoice 9 · Sable's notebook");
  });
  it("S28 a second copy found at confirmation stays named in the result", async () => {
    server.on["forget-similar"] = () => ({ removed: ["0"], changed: true, stillThere: ["1"] });
    await offer(2);
    await select(0, 1);
    await press("Forget these 2 too");
    expect(text()).toContain("1 is still there.Pine delivery 1 · Sable's notebook");
    expect(text()).toContain("1 similar line was forgotten too.");
  });
  it("S6 ten matches alone have no more notice", async () => {
    await offer(10);
    expect(ticks()).toHaveLength(10);
    expect(host.querySelector(".fz-list")?.nextElementSibling?.textContent).not.toBe("More");
  });
  it("S7 changed lines remain visible despite running sessions", async () => {
    server.on["forget-similar"] = () => ({ removed: ["0"], changed: true, pending: ["engine-sessions"] });
    await offer(3);
    await select(0, 1);
    await press("Forget these 2 too");
    const dialog = host.querySelector(".forget-similar");
    expect([dialog?.querySelector('[role="alert"]')?.textContent, dialog?.querySelector(".fz-list b")?.textContent,
      ticks().map(box => [box.checked, box.disabled])]).toEqual(["Some lines changed and were left alone.", "Pine delivery 1", [[false, true]]]);
    expect(text()).not.toContain("disk is connected");
    await press("Keep them");
    expect(text()).not.toContain("Pine delivery 1");
    expect(text()).not.toContain(t("memoryNotes.forgotten"));
  });
  it("FS6 retries just the outstanding selection", async () => {
    server.on["forget-similar"] = () => ({ removed: ["1", "2"], diskMissing: true });
    await offer(3);
    await select(0, 1, 2);
    expect(button("Forget these 3 too")).toBeDefined();
    await press("Forget these 3 too");
    expect(text()).toContain("2 similar lines were forgotten. 1 is still there.");
    expect(text()).toContain("“Pine delivery 0” is in Project Kitchen");
    expect(text()).toContain("It is still there. Try again when the disk is connected.");
    server.on["forget-similar"] = body => ({ removed: body.ids });
    await press("Try again");
    expect(sent("forget-similar")[1].ids).toEqual(["0"]);
    expect(text()).toContain("3 similar lines were forgotten too.");
  });
  it("R9 a stale selection is never reported as a disconnected disk", async () => {
    server.on["forget-similar"] = () => ({ removed: [], changed: true });
    await offer(1);
    await select(0);
    await press("Forget this 1 too");
    expect(text()).toContain("The line changed. Nothing was removed.");
    expect(host.querySelector(".fz-list b")?.textContent).toBe("Pine delivery 0");
    expect(text()).not.toContain("disk is connected");
    expect(text()).not.toContain("Try again");
  });
  it.each([
    [{ derivedCleanup: "pending" }, "Cleanup is still in progress."],
    [{ pending: ["engine-sessions"] }, t("memoryNotes.forgotten")],
    [{ pending: ["legacy-copy"] }, t("memoryNotes.forgottenAtNextStart")],
  ] as const)("R10 cleanup still owed takes priority over a count %j", async (owed, message) => {
    server.on["forget-similar"] = body => ({ removed: body.ids, ...owed });
    await offer(1);
    await select(0);
    await press("Forget this 1 too");
    expect(text()).toContain(message);
    expect(text()).not.toContain("1 similar line was forgotten too.");
  });
  it("FS12 keeps the original pending cleanup notice after a similar line is removed", async () => {
    server.status = status({ deletion: { pending: 1 } });
    const real = server.on.forget!;
    server.on.forget = body => ({ ...real(body) as object, derivedCleanup: "pending" });
    server.on["forget-similar"] = body => ({ removed: body.ids });
    await offer(1);
    await select(0);
    expect(button("Forget this 1 too")).toBeDefined();
    await press("Forget this 1 too");
    expect(text()).toContain("still clearing it from Sable's notebook.");
    expect(text()).toContain("1 similar line was forgotten too.");
  });
});

it("a retry cannot claim completion if the refreshed status still has a writer", async () => {
  const real = server.on.forget!;
  await openMemory();
  server.on.forget = body => { real(body); server.status = new Error("offline"); throw refusal(503, "MEMORY_NOTEBOOK_NOT_CLEANED"); };
  await press("Forget"); await press("Forget it");
  server.on["forget-retry"] = () => {
    server.status = status({ forget: { all: false, finished: false, bots: [], pending: ["turn"] } });
    return { forget: { finished: true, bots: [], pending: [] } };
  };
  await press("Try again"); await settled();
  expect(text()).toContain("A forget isn't finished");
  expect(text()).not.toContain("Forget finished.");
});
