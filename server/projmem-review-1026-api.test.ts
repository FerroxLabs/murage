// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 owner report (12-09): Needs you > Memories said a project "would like to remember 1 thing" for a proposal whose
// words were already kept in that project, and the card never went away. Through the real server: a project made with
// POST /api/projects, the owner's Keep through POST /api/memory/action, the count read from GET /api/inbox (the card and
// the Needs you badge). A Keep closes the other proposals of the same words in the same place; Drop closes that one proposal
// and nothing else; one that an earlier version left behind is closed by the one-time pass after the start. A different
// proposal, and one whose words only match a captured message line, stay (the controls).
// Synthetic fixture text only; loopback server, no network or credentials.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { owingJobs } from "./testing/forgetblank-server.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, bot: { id: string };
let made = 0;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = { status: response.status, body: (await response.json()) as any };
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const withDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
};

/** A project and its room scope, the place its kept memories and its proposals live. */
async function project(mode: "bots" | "chat" = "bots") {
  const made_ = ++made;
  const group = (await api("POST", "/api/projects", { clientId: `projmem-${made_}`, purpose: `Book project ${made_}`, mode, members: [bot.id], leadBotId: bot.id })).group as { id: string; threadId: string };
  const scope = withDb(db => {
    const found = db.prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?").get(group.id) as { id: string } | undefined;
    if (found) return found.id;
    const id = randomUUID();
    db.prepare("INSERT INTO memory_scopes VALUES(?,'room',?,'[]',0)").run(id, group.id);
    return id;
  });
  return { group, scope };
}
/** A bot's proposal waiting in that place (what a bot's memory_save leaves for the owner). */
const propose = (scope: string, text: string, kind = "fact", state = "candidate") => withDb(db => {
  const id = randomUUID(), at = Date.now() + ++made;
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,?,?,'assistant-inference',?,0,?,NULL,NULL,?)").run(id, scope, kind, text, state, at, at);
  return id;
});
const state = (id: string) => withDb(db => (db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(id) as { state: string }).state);
/** Every memory table cell holding these words (as forgetclaims-1025.test.ts C2): messages.db memory_* and project_* tables and every table of
 * memory-index.db (virtual tables are read through their own shadow tables). `file:table.column` -> rows. */
const cells = (words: string) => {
  const found: Record<string, number> = {};
  for (const [file, memoryTable] of [["messages.db", (name: string) => /^(memory|project)_/.test(name)], ["memory-index.db", () => true]] as const) {
    if (!existsSync(join(fixture.info.dataDir, file))) continue;
    const db = new DatabaseSync(join(fixture.info.dataDir, file), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row.name)).filter(memoryTable))
        for (const column of db.prepare(`PRAGMA table_info("${table}")`).all().map(row => String(row.name))) {
          const rows = Number((db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE instr(CAST("${column}" AS TEXT),?)>0`).get(words) as { n: number }).n);
          if (rows) found[`${file}:${table}.${column}`] = rows;
        }
    } finally { db.close(); }
  }
  return found;
};
const owed = () => withDb(db => owingJobs(db).length > 0);
/** The closed proposal's projection receipt settles once the worker removes it from the index. */
const receipt = (id: string) => withDb(db => (db.prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id=? AND record_version=1").get(id) as { lexical_status: string } | undefined)?.lexical_status);
const indexed = (words: string) => Object.keys(cells(words)).some(cell => cell.startsWith("memory-index.db:"));
const inIndexBytes = (words: string) => ["memory-index.db", "memory-index.db-wal"].some(file => {
  try { return readFileSync(join(fixture.info.dataDir, file)).includes(Buffer.from(words)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
});
/** The owner keeps a proposal and takes the Keep back: it waits again, and its words are in the search index (review.ts reviewUndo). */
async function keptThenUndone(scope: string, text: string, words: string) {
  const id = propose(scope, text), keep = randomUUID();
  await api("POST", "/api/memory/action", { action: "review-keep", actionId: keep, id, version: 1 });
  await api("POST", "/api/memory/action", { action: "review-undo", actionId: randomUUID(), keepActionId: keep, id, version: 1 });
  expect(state(id), "setup: the Undo made it wait again").toBe("candidate");
  await expect.poll(() => indexed(words) && receipt(id) === "indexed", { timeout: 60_000, message: "setup: the waiting proposal's words are in the search index, its receipt settled" }).toBe(true);
  return id;
}
/** What Needs you shows for this project: the card's count, from the Inbox read the card and the badge come from. */
const waiting = async (groupId: string) => ((await api("GET", "/api/inbox?view=decisions")).memoryWaiting ?? []).find((row: any) => row.id === groupId)?.waiting ?? 0;

async function expectCleanPrompt(group: { id: string; threadId: string }, text: string, words: string[]) {
  await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId });
  await expect.poll(() => {
    if (!existsSync(fixture.fixtureTurnLogPath)) return false;
    const row = readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").find(line => line.includes(text));
    return !!row && words.every(word => !row.includes(word));
  }, { timeout: 20_000, message: "the prompt reaches the engine without the dropped words" }).toBe(true);
}

posixOnly("a project's memory proposals in Needs you", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: [] } });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    const instance = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification");
    bot = (await api("POST", "/api/bots", { name: "Sable", modelSelection: { instanceId: "verification", model: instance.models.options[0]?.id || instance.models.default } })).bot;
    await api("GET", "/api/memory/status");
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W-KEPT: a proposal whose words were already kept in the project is not waiting; a different one is", async () => {
    const { group, scope } = await project();
    const first = propose(scope, "The book launch is on the first Friday of March");
    const again = propose(scope, "The book launch is on the first Friday of March");
    const other = propose(scope, "Chapter drafts go to the editor on Mondays");
    // a captured message line with the same words is not a kept memory (control)
    propose(scope, "Chapter drafts go to the editor on Mondays", "source", "active");
    const keptHere = propose(scope, "Signed copies go to the launch party");
    const twinHere = propose(scope, "Signed copies go to the launch party");
    expect(await waiting(group.id)).toBe(5);
    // the chat card's Keep and the older review screen (approve)
    await api("POST", "/api/memory/action", { action: "approve", id: first, version: 1 });
    expect(state(first)).toBe("active");
    expect(await waiting(group.id)).toBe(3);
    expect(state(again)).toBe("superseded");
    // Keep in Needs you
    await api("POST", "/api/memory/action", { action: "review-keep", actionId: randomUUID(), id: keptHere, version: 1 });
    expect(state(twinHere)).toBe("superseded");
    expect(await waiting(group.id)).toBe(1);
    expect(state(other)).toBe("candidate");
  }, 60_000);

  it("W-DROP: Drop closes that one proposal and leaves the count at once; nothing else changes", async () => {
    const { group, scope } = await project();
    const dropped = propose(scope, "Cover art is due in two weeks");
    const other = propose(scope, "The print run is five hundred copies");
    expect(await waiting(group.id)).toBe(2);
    const answer = await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "review-drop", id: dropped, version: 1 }) });
    expect(answer.status).toBe(200);
    expect(await waiting(group.id)).toBe(1);
    expect([state(dropped), state(other)]).toEqual(["superseded", "candidate"]);
  }, 60_000);

  it("W-UPGRADE: a proposal an earlier version left waiting beside its kept words is closed by the one-time pass", async () => {
    const { group, scope } = await project();
    // what 1.0.25 left on disk: one of two proposals of the same words kept, the other still a proposal
    const kept = propose(scope, "Readers want a paperback edition", "fact", "active");
    const orphan = propose(scope, "Readers want a paperback edition");
    const other = propose(scope, "The audiobook narrator is booked for April");
    expect(await waiting(group.id)).toBe(2);
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    await expect.poll(() => state(orphan), { timeout: 30_000 }).toBe("superseded");
    expect(state(other)).toBe("candidate");
    expect(await waiting(group.id)).toBe(1);
    // the closed leftover keeps no words: a Forget of the kept words leaves them nowhere
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: kept });
    await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
    expect(cells("Readers want a paperback edition")).toEqual({});
  }, 120_000);

  it("W-DROP-TWICE: a second press on Drop (a double click, a second window) is answered as done and changes nothing", async () => {
    const { group, scope } = await project();
    const dropped = propose(scope, "The launch venue holds eighty people");
    const other = propose(scope, "Review copies go out in February");
    await api("POST", "/api/memory/action", { action: "review-drop", id: dropped, version: 1 });
    const again = await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "review-drop", id: dropped, version: 1 }) });
    expect({ status: again.status, result: ((await again.json()) as any).result?.status }).toEqual({ status: 200, result: "dropped" });
    expect([state(dropped), state(other), await waiting(group.id)]).toEqual(["superseded", "candidate", 1]);
    // the dropped proposal keeps no words in any memory row or index
    expect(cells("The launch venue holds eighty people")).toEqual({});
  }, 60_000);

  // A proposal closed as the twin of a kept one, then the owner's Forget of the kept one (store off, the 1.0.26 default): no memory row,
  // evidence or index of the app's data folder keeps the words. Both ways round: the older proposal kept and the newer closed, and the newer
  // kept and the older closed.
  for (const keep of ["older", "newer"] as const) it(`W-FORGET-TWIN (${keep} kept): Forget of the kept words leaves them in no memory row, evidence or index, the closed twin included`, async () => {
    const words = `fixture-twinword-${keep}`, text = `The launch cake recipe is ${words}`;
    const { group, scope } = await project();
    const older = propose(scope, text), newer = propose(scope, text);
    const other = propose(scope, "The launch playlist is ready");
    const [kept, twin] = keep === "older" ? [older, newer] : [newer, older];
    await api("POST", "/api/memory/action", { action: "review-keep", actionId: randomUUID(), id: kept, version: 1 });
    expect([state(kept), state(twin), await waiting(group.id)], "setup: the Keep closed the twin").toEqual(["active", "superseded", 1]);
    expect(Object.keys(cells(words)).length, "setup: the store holds the words before the Forget").toBeGreaterThan(0);
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: kept });
    await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
    expect(cells(words)).toEqual({});
    expect(state(other)).toBe("candidate");
  }, 180_000);

  // A proposal an Undo made waiting again was indexed with its words: closing it takes them out of the index too.
  it("W-INDEX-DROP: Drop of a proposal whose Keep was undone leaves its words in no memory row or index", async () => {
    const { scope } = await project();
    const id = await keptThenUndone(scope, "The launch banner is fixture-idxdrop blue", "fixture-idxdrop");
    await api("POST", "/api/memory/action", { action: "review-drop", id, version: 1 });
    await expect.poll(() => cells("fixture-idxdrop"), { timeout: 60_000 }).toEqual({});
    // and its receipt settles: no removal is left owed for ever (Settings would show a deletion pending)
    await expect.poll(() => receipt(id), { timeout: 60_000 }).toBe("deleted");
  }, 180_000);

  it.each(["paused", "off"] as const)("W-PAUSED-DROP: Drop erases an indexed proposal while memory is %s and stays erased after resume", async mode => {
    const { group, scope } = await project("chat");
    const words = `fixture-drop-${mode}`;
    const send = async (label: string) => {
      const text = `What color is the launch banner? ${label}`;
      await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId });
      await expect.poll(() => {
        if (!existsSync(fixture.fixtureTurnLogPath)) return false;
        const row = readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").find(line => line.includes(text));
        if (!row) return false;
        return !row.includes(words);
      }, { timeout: 20_000, message: `the ${label} prompt reaches the engine without the dropped words` }).toBe(true);
    };
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const id = await keptThenUndone(scope, `The launch banner is ${words} blue`, words);
    await api("POST", "/api/memory/action", { action: "configure", mode });
    expect((await api("GET", "/api/memory/status")).mode).toBe(mode);
    expect(indexed(words), "the mode switch alone leaves the indexed proposal intact").toBe(true);
    await api("POST", "/api/memory/action", { action: "review-drop", id, version: 1 });
    await expect.poll(() => indexed(words), { timeout: 60_000, message: "Drop removes the indexed words before memory resumes" }).toBe(false);
    await expect.poll(() => receipt(id), { timeout: 60_000 }).toBe("deleted");
    await send(`next with memory ${mode}`);
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
    await send(`after resuming from ${mode}`);
    expect(cells(words)).toEqual({});
    expect(receipt(id)).toBe("deleted");
  }, 180_000);

  it.each(["active", "paused", "off"] as const)("W-EDIT-DROP: Drop erases both versions with memory %s", async mode => {
    const { group, scope } = await project("chat");
    const old = `fixtureprior${mode}`, edited = `fixturerevised${mode}`;
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const id = await keptThenUndone(scope, `The launch banner is ${old} blue`, old);
    expect(inIndexBytes(old), "setup: the original version is in the index file or its WAL").toBe(true);
    const other = propose(scope, "Another banner stands by the entrance");
    const actionId = randomUUID(), keep = mode === "active";
    const edit = await api("POST", "/api/memory/action", { action: "review-edit", actionId, id, version: 1, text: `The launch banner is ${edited} green`, keep });
    expect(edit.result).toMatchObject({ status: keep ? "kept" : "edited", version: 2 });
    if (keep) {
      const undo = await api("POST", "/api/memory/action", { action: "review-undo", actionId: randomUUID(), keepActionId: actionId, id, version: 2 });
      expect(undo.result).toMatchObject({ status: "waiting", version: 2 });
    }
    await api("POST", "/api/memory/action", { action: "configure", mode });
    expect((await api("GET", "/api/memory/status")).mode).toBe(mode);
    await api("POST", "/api/memory/action", { action: "review-drop", id, version: 2 });
    const rowWords = (word: string) => Object.keys(cells(word)).filter(cell => cell.startsWith("messages.db:"));
    expect({ prior: rowWords(old), revised: rowWords(edited) }, `Drop clears both records with memory ${mode}`).toEqual({ prior: [], revised: [] });
    await expect.poll(() => ({ present: indexed(old) || indexed(edited), receipt: receipt(id) }), { timeout: 60_000, message: `Drop removes both projections with memory ${mode}` }).toEqual({ present: false, receipt: "deleted" });
    await expect.poll(() => inIndexBytes(old) || inIndexBytes(edited), { timeout: 60_000 }).toBe(false);
    expect(state(other)).toBe("candidate");
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    await expectCleanPrompt(group, `What color is the launch banner after editing in ${mode} mode?`, [old, edited]);
  }, 180_000);

  it("G-DROP-RESTART: restarting after Drop leaves an indexed proposal's words gone", async () => {
    const { group, scope } = await project("chat");
    const words = "fixturedroprestart";
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const id = await keptThenUndone(scope, `The launch banner is ${words} violet`, words);
    await api("POST", "/api/memory/action", { action: "review-drop", id, version: 1 });
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    await expect.poll(() => ({ cells: cells(words), receipt: receipt(id) }), { timeout: 60_000 }).toEqual({ cells: {}, receipt: "deleted" });
    await expect.poll(() => inIndexBytes(words), { timeout: 60_000 }).toBe(false);
    await expectCleanPrompt(group, "What color is the launch banner after restarting?", [words]);
  }, 180_000);

  it("G-EDIT-DROP-HISTORY: dropping a draft preserves retained history in the same family", async () => {
    const { scope } = await project();
    const kept = "The earlier banner was hand-painted";
    const id = propose(scope, kept, "fact", "superseded");
    withDb(db => db.prepare("INSERT INTO memory_records SELECT id,2,scope_id,kind,?,'assistant-inference','candidate',0,?,NULL,NULL,? FROM memory_records WHERE id=? AND version=1")
      .run("The next banner has brass lettering", Date.now(), Date.now(), id));
    await api("POST", "/api/memory/action", { action: "review-edit", actionId: randomUUID(), id, version: 2, text: "The next banner has silver lettering" });
    await api("POST", "/api/memory/action", { action: "review-drop", id, version: 3 });
    expect(withDb(db => db.prepare("SELECT text FROM memory_records WHERE id=? AND version=1").get(id)?.text)).toBe(kept);
  }, 60_000);

  it.each(["edit", "no edit"] as const)("W-DROP-ENTITIES: Drop clears extracted labels after %s", async mode => {
    const { scope } = await project();
    const label = mode === "edit" ? "fixtureeditedentity" : "fixtureplainentity";
    const id = propose(scope, "The launch plans are tentative");
    // Consolidation stores the extractor's subject and predicate separately from the proposal text.
    withDb(db => db.prepare("UPDATE memory_record_details SET entities=? WHERE record_id=? AND record_version=1")
      .run(JSON.stringify([label, "launch plans"]), id));
    expect(cells(label)).toEqual({ "messages.db:memory_record_details.entities": 1 });
    const version = mode === "edit" ? (await api("POST", "/api/memory/action", {
      action: "review-edit", actionId: randomUUID(), id, version: 1, text: "The launch date is tentative",
    })).result.version : 1;
    await api("POST", "/api/memory/action", { action: "review-drop", id, version });
    expect(cells(label), `Drop clears extracted labels after ${mode}`).toEqual({});
  }, 60_000);

  it("W-INDEX-TWIN: a Keep that closes an undone, indexed twin, then Forget of the kept one, leaves the words in no memory row or index", async () => {
    const { scope } = await project();
    const text = "The launch flyer is fixture-idxtwin green";
    const twin = await keptThenUndone(scope, text, "fixture-idxtwin");
    const kept = propose(scope, text);
    await api("POST", "/api/memory/action", { action: "review-keep", actionId: randomUUID(), id: kept, version: 1 });
    expect(state(twin), "setup: the Keep closed the undone twin").toBe("superseded");
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: kept });
    await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
    await expect.poll(() => cells("fixture-idxtwin"), { timeout: 60_000 }).toEqual({});
    // and its receipt settles: no removal is left owed for ever (Settings would show a deletion pending)
    await expect.poll(() => receipt(twin), { timeout: 60_000 }).toBe("deleted");
  }, 240_000);

  it("W-INDEX-UPGRADE: the start pass closing an undone, indexed leftover, then Forget of the kept words, leaves them in no memory row or index", async () => {
    const { scope } = await project();
    const text = "The launch stage is fixture-idxup red";
    const orphan = await keptThenUndone(scope, text, "fixture-idxup");
    // what 1.0.25 left on disk: the same words kept beside it
    const kept = propose(scope, text, "fact", "active");
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    await expect.poll(() => state(orphan), { timeout: 30_000 }).toBe("superseded");
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: kept });
    await expect.poll(owed, { timeout: 120_000, message: "the revocation job drained (no phase owed)" }).toBe(false);
    await expect.poll(() => cells("fixture-idxup"), { timeout: 60_000 }).toEqual({});
    // and its receipt settles: no removal is left owed for ever (Settings would show a deletion pending)
    await expect.poll(() => receipt(orphan), { timeout: 60_000 }).toBe("deleted");
  }, 240_000);
});
