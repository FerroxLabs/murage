// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 recent-work brief (MAIN-RULING membrief, Option A). Entry point: buildMemoryBundle (bundle.ts), the function the direct-turn
// dispatch calls (index.ts, firstThreadTurn from the thread's own history). Synthetic fixture text only; no engine, no network.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { captureMessage } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { setMemoryMode } from "./repository.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { forgetMemory } from "./forget.ts";
import { writeEpisode } from "./pip-episodes.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const T0 = 1_760_000_000_000;
const DAY = 86_400_000;
/** The walk reads at most this many of the newest rows (recent-brief.ts RECENT_ROW_CAP). */
const ROW_CAP = 2000;
const roster = { bots: [{ id: "moss", threadId: "private", tasks: [] as Array<{ threadId: string }> }], groups: [] as never[] };
const ticket = ownerMemoryTicket();
const emptyBridge = { search: async () => ({ hits: [], vectorRows: 0 }) };

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); setMemoryCaptureRoster(() => roster as never);
});
afterEach(() => { setMemoryCaptureRoster(null); });

const scopeOf = () => String(database().prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key='moss'").get()!.id);
const access = (threadId = "private", notOwnerAudience = false, rosterOf: unknown = roster) => {
  const registry = new InternalCapabilities(), generation = registry.begin("moss", threadId);
  const token = registry.mint({ botId: "moss", threadId, generation, depth: 0, kind: "memory", skillAuthoring: false, ...(notOwnerAudience ? { notOwnerAudience: true as const } : {}) });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => rosterOf as never);
};
/** An owner statement the owner saved (no evidence needed), `age` ms before the fixture's now. */
function statement(id: string, text: string, age: number) {
  insertMemoryRecord(database(), { id, version: 1, scopeId: scopeOf(), kind: "preference", text, assertion: "owner-statement", state: "active", validFrom: T0, createdAt: Date.now() - age });
}
/** A model episode over four owner turns (writeEpisode needs three), created `age` ms ago. */
function episode(tag: string, text: string, age: number) {
  const handles = Array.from({ length: 4 }, (_, i) => {
    const id = `${tag}-m${i}`, at = T0 + i;
    storeAnchorMessage(database(), "private", id, `Message ${i} about ${tag}.`, "user", at);
    captureMessage(database(), "private", { id, at, role: "user", kind: "text", text: `Message ${i} about ${tag}.`, origin: "desktop" } as never);
    return { sourceId: `message:private:${id}`, revision: 1, start: 0, end: 10 };
  });
  database().exec("UPDATE memory_jobs SET status='complete',cursor=100");
  expect(writeEpisode(database(), { botId: "moss", scopeId: scopeOf(), threadId: "private", closingMessageId: `${tag}-m3`, text, handles }).written).toBe(true);
  const id = String(database().prepare("SELECT id FROM memory_records WHERE kind='episode' AND text=?").get(text)!.id);
  database().prepare("UPDATE memory_records SET created_at=? WHERE id=?").run(Date.now() - age, id);
  return id;
}
const GOOD = (what: string) => `We spent the morning on the ${what} and agreed to review the ${what} notes on Friday.`;
const build = (over: Record<string, unknown> = {}, who = access()) => buildMemoryBundle("", who, emptyBridge, { allowance: LineageAllowance.tool(), ownerTurn: true, firstThreadTurn: true, continuity: true, ...over } as never);
const roomRoster = { bots: roster.bots, groups: [{ id: "den", name: "Den", threadId: "room-thread", memberIds: ["moss"] }] };

describe("recent-work brief (Option A)", () => {
  it("first turn of a new owner thread carries the 5 newest owner statements and the 5 newest episodes of the last 2 days, fenced and in evidence", async () => {
    for (let i = 0; i < 7; i++) statement(`own-${i}`, `Owner preference number ${i} about the garden.`, (7 - i) * 1000);
    ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf"].forEach((w, i) => episode(w, GOOD(w), (8 - i) * 3_600_000));
    const stale = episode("hotel", GOOD("hotel"), 3 * DAY);
    const bundle = await build();
    // the 5 newest statements (6..2), not 1 or 0
    for (let i = 2; i < 7; i++) expect(bundle.text).toContain(`Owner preference number ${i} about the garden.`);
    expect(bundle.text).not.toContain("number 1 about");
    expect(bundle.text).not.toContain("number 0 about");
    // the 5 newest episodes of the last 2 days: charlie..golf; not alpha/bravo (over the cap), not hotel (3 days old)
    for (const w of ["charlie", "delta", "echo", "foxtrot", "golf"]) expect(bundle.text).toContain(`review the ${w} notes on Friday`);
    expect(bundle.text).not.toContain("alpha notes");
    expect(bundle.text).not.toContain("bravo notes");
    expect(bundle.text).not.toContain("hotel notes");
    expect(bundle.recordVersions.map(r => r.id)).not.toContain(stale);
    // evidence list, receipt rows and a line each inside the fence
    expect(bundle.evidence.length).toBe(10);
    expect(bundle.recordVersions.length).toBe(10);
    expect(bundle.text).toMatch(/^[\s\S]*<[^>]+>\n(- m\d+ [^\n]*\n){9}- m10 [^\n]*\n<\/[^>]+>/);
    // the episodes' source messages ride sourceVersions, so a forget of one resets a session that holds the brief
    expect(bundle.sourceVersions.map(s => s.id)).toContain("message:private:golf-m0");
  });

  it("second turn, a guest reader and an absent flag carry none of it", async () => {
    statement("own-a", "Owner preference about the garden.", 1000);
    episode("alpha", GOOD("alpha"), 3_600_000);
    expect((await build({ firstThreadTurn: false })).text).not.toContain("garden");
    expect((await build({ firstThreadTurn: undefined })).text).not.toContain("alpha notes");
    expect((await build({ ownerTurn: false })).text).not.toContain("garden");
    expect((await build()).text).toContain("garden");
  });

  it("a forgotten statement and an episode whose source was forgotten are left out, and the brief still builds", async () => {
    statement("own-keep", "Owner preference to keep about tea.", 1000);
    statement("own-gone", "Owner preference forgotten about coffee.", 500);
    const gone = episode("alpha", GOOD("alpha"), 3_600_000), kept = episode("bravo", GOOD("bravo"), 7_200_000);
    expect((await build()).text).toContain("alpha notes");
    forgetMemory(ticket, { kind: "record", id: "own-gone" });
    forgetMemory(ticket, { kind: "source", id: "message:private:alpha-m1" });
    const bundle = await build();
    expect(bundle.text).toContain("tea");
    expect(bundle.text).not.toContain("coffee");
    expect(bundle.text).not.toContain("alpha notes");
    expect(bundle.text).toContain("bravo notes");
    expect(bundle.recordVersions.map(r => r.id)).toEqual(expect.arrayContaining(["own-keep", kept]));
    expect(bundle.recordVersions.map(r => r.id)).not.toContain(gone);
  });

  it("with Continuity off the statements still ride and no episode does; with it on both do", async () => {
    statement("own-a", "Owner preference about the garden.", 1000);
    for (const w of ["alpha", "bravo", "charlie"]) episode(w, GOOD(w), 3_600_000);
    const off = await build({ continuity: false });
    expect(off.text).toContain("garden");
    expect(off.text).not.toContain("alpha notes");
    expect(off.recordVersions.length).toBe(1);
    expect((await build({ continuity: undefined })).recordVersions.length).toBe(1);
    expect((await build()).recordVersions.length).toBe(4);
  });

  it("a room turn carries no brief, though the same rows ride the owner's own thread", async () => {
    reconcileMemoryRoster(roomRoster as never);
    statement("own-a", "Owner preference about the garden.", 1000);
    episode("alpha", GOOD("alpha"), 3_600_000);
    expect((await build({}, access("private", false, roomRoster))).recordVersions.length).toBe(2);
    const room = await build({}, access("room-thread", false, roomRoster));
    expect(room.text).not.toContain("garden");
    expect(room.recordVersions).toEqual([]);
  });

  it("a turn not proven to be the owner's carries no brief, though the same rows ride the owner's own thread", async () => {
    statement("own-a", "Owner preference about the garden.", 1000);
    episode("alpha", GOOD("alpha"), 3_600_000);
    expect((await build({}, access("private", false))).recordVersions.length).toBe(2);
    const guest = await build({}, access("private", true));
    expect(guest.text).not.toContain("garden");
    expect(guest.recordVersions).toEqual([]);
  });

  it("a thread with no recent work builds the same bundle as before", async () => {
    const withFlag = await build(), without = await build({ firstThreadTurn: false });
    expect(withFlag.text).toBe(without.text);
    expect(withFlag.recordVersions).toEqual([]);
  });

  it.each([1, 10, 1000])("with %i owner statements it reads a bounded number of rows and returns at most 5", async count => {
    const db = database();
    db.exec("BEGIN");
    for (let i = 0; i < count; i++) statement(`own-${String(i).padStart(4, "0")}`, `Owner preference ${i} about the garden.`, (count - i) * 1000);
    db.exec("COMMIT");
    const bundle = await build();
    expect(bundle.recordVersions.length).toBe(Math.min(5, count));
    expect(bundle.recordVersions[0].id).toBe(`own-${String(count - 1).padStart(4, "0")}`);
  });

  it("a flood of unrelated newer rows ends the walk at its row cap, not at the end of the table", async () => {
    const db = database();
    statement("own-old", "Owner preference older than the flood.", 5000);
    db.exec("BEGIN");
    for (let i = 0; i < ROW_CAP + 50; i++) insertMemoryRecord(db, { id: `flood-${i}`, version: 1, scopeId: scopeOf(), kind: "note", text: `x ${i}`, assertion: "tool-observation", state: "active", validFrom: T0, createdAt: Date.now() });
    db.exec("COMMIT");
    expect((await build()).recordVersions).toEqual([]);
  });
  it("rows that are not active do not use up the walk's row cap", async () => {
    const db = database();
    statement("own-old", "Owner preference older than the retired rows.", 5000);
    db.exec("BEGIN");
    for (let i = 0; i < ROW_CAP + 50; i++) insertMemoryRecord(db, { id: `retired-${i}`, version: 1, scopeId: scopeOf(), kind: "preference", text: `retired ${i}`, assertion: "owner-statement", state: "superseded", validFrom: T0, createdAt: Date.now() });
    db.exec("COMMIT");
    expect((await build()).recordVersions.map(r => r.id)).toEqual(["own-old"]);
  });
  it("rows inserted late with an old created_at do not displace the newest records (episodes and statements)", async () => {
    for (let i = 0; i < 5; i++) statement(`own-new-${i}`, `Recent owner preference ${i} about the garden.`, (i + 1) * 1000);
    ["alpha", "bravo"].forEach((w, i) => episode(w, GOOD(w), (i + 1) * 3_600_000));
    // inserted AFTER the recent ones, so they hold the newest rowids, but written long ago (an import, a restore)
    for (let i = 0; i < 5; i++) statement(`own-old-${i}`, `Backdated owner preference ${i} about the garden.`, 90 * DAY + i);
    episode("hotel", GOOD("hotel"), 3 * DAY);
    const bundle = await build();
    for (let i = 0; i < 5; i++) expect(bundle.text).toContain(`Recent owner preference ${i} about the garden.`);
    expect(bundle.text).not.toContain("Backdated");
    expect(bundle.text).not.toContain("hotel notes");
    expect(bundle.text).toContain("alpha notes");
    expect(bundle.text).toContain("bravo notes");
    expect(bundle.recordVersions.length).toBe(7);
  });

  it("the first-turn decision reads the unfiltered thread: another owner message, a longer history or a filtered row is history", async () => {
    const { isFirstOwnerTurn } = await import("./recent-brief.ts");
    const own = new Set(["u2"]);
    const tail = (messages: Array<[string, string]>, hasMore = false) => ({ messages: messages.map(([id, role]) => ({ id, role })), hasMore });
    expect(isFirstOwnerTurn(tail([["u2", "user"]]), own)).toBe(true);
    expect(isFirstOwnerTurn(tail([["g1", "bot"], ["u2", "user"]]), own)).toBe(true);
    expect(isFirstOwnerTurn(tail([["u1", "user"], ["b1", "bot"], ["u2", "user"]]), own)).toBe(false);
    expect(isFirstOwnerTurn(tail([["u1", "user"], ["u2", "user"]]), own)).toBe(false);
    expect(isFirstOwnerTurn(tail([["u2", "user"]], true), own)).toBe(false);
  });
  it("until the age-key table is built the brief is left out rather than ordered by insertion", async () => {
    statement("own-a", "Owner preference about the garden.", 1000);
    expect((await build()).text).toContain("garden");
    database().exec("UPDATE memory_record_keys_build SET ready=0");
    expect((await build()).recordVersions).toEqual([]);
  });
});
