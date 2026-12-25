// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// q1026-memsettings (MAIN-RULING 2026-12-01T12:39:46Z "Settings client of the new core"): Settings > Memory lists the core's notes, forgets
// one, and keeps or turns down a held save, through the owner actions of server/memcore/door.ts. The shipped SettingsModal is opened on the
// Memory page inside the real StoreProvider; every request goes over HTTP to a started server with the core switched on
// (MURAGE_MEMCORE=1), and each row reads the core back over the same owner route. Only the surface detector is fixed to "desktop"; the
// desktop proof itself is the server's. The core file is filled before the server serves, through the core's own note store.
// Owners: this witness and src/components/MemoryNotesCard.tsx = lane q1026-memsettings; the door = q1025-memcore / q1025-memraw-cutover.
import { StrictMode, act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { LEXICAL_AGE_SCHEMA } from "../../server/memory/age-index.ts";
import { secureDeleteFts } from "../../server/memory/fts-delete.ts";

vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));

const NOTE = { forget: "The fixture keeps teal kettles.", stays: "The fixture keeps ochre spoons." };
const HELD = { keep: "The fixture parks at bay seven.", decline: "The fixture waters ferns on Sundays." };

let fixture: VerificationServer, root: Root, host: HTMLElement, headers: Record<string, string>;
const realFetch = globalThis.fetch;
/** What the core holds, read over the owner route the card uses (not through the card). */
async function core() {
  const response = await realFetch(fixture.info.url + "/api/memory/action", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ action: "notes-list", limit: 200 }) });
  const body = await response.json() as { notes?: Array<{ text: string; state: string }>; waiting?: Array<{ text: string }> };
  return { notes: (body.notes ?? []).filter(note => note.state === "active").map(note => note.text).sort(), waiting: (body.waiting ?? []).map(row => row.text).sort() };
}
const card = () => document.querySelector<HTMLElement>('[data-testid="memory-notes"]');
const shown = (selector: string) => [...(card()?.querySelectorAll<HTMLElement>(selector) ?? [])].map(row => row.querySelector("p")?.textContent ?? "").sort();
const button = (label: string) => [...(card()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(item => item.getAttribute("aria-label") === label || item.textContent === label);
/** Waits for `check`; `soft` gives up quietly so the row's own assertion says what is missing (a base without the card). */
async function until(check: () => boolean, what: string, soft = false) {
  const deadline = Date.now() + 20_000;
  while (!check()) { if (Date.now() > deadline) { if (soft) return; throw Error(`timed out: ${what}`); } await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); }); }
}
/** Presses the card's button, if the card drew it; a missing button is left to the row's assertion. */
async function press(label: string) {
  const target = button(label);
  if (target) await act(async () => { target.click(); });
}

beforeAll(async () => {
  const door = pathToFileURL(join(process.cwd(), "server/memcore/door.ts")).href, store = pathToFileURL(join(process.cwd(), "server/memcore/note-store.ts")).href;
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000, instrumentationSource: `
    process.env.MURAGE_MEMCORE = '1';
    const fs = await import('node:fs'); const seeded = process.env.MURAGE_DATA_DIR + '/fixture-seeded';
    if (!fs.existsSync(seeded)) { // a restart reloads this profile without seeding it again
    const {openMemcore,closeMemcore} = await import(${JSON.stringify(door)}); const {saveNote,holdSave} = await import(${JSON.stringify(store)});
    const index = openMemcore(process.env.MURAGE_DATA_DIR);
    index.atomic(() => { let n = 0; for (const text of ${JSON.stringify(Object.values(NOTE))}) { const record = 'nr_settingsfixture' + (++n);
      const written = saveNote(index.database, {bot:'fixture-ada', place:'direct:fixture-ada', text, record, at: 1_700_000_000_000 + n});
      index.upsert([{id:record, version:1, scopeId:'direct:fixture-ada', text:written.text, deleted:false, at:written.at}]); }
      let m = 0; for (const text of ${JSON.stringify(Object.values(HELD))}) holdSave(index.database, {bot:'fixture-ada', place:'direct:fixture-ada', text, record:'nr_settingsheld' + (++m), at: 1_700_000_100_000 + m}); });
    closeMemcore(); fs.writeFileSync(seeded, ''); }
  ` });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => realFetch(typeof input === "string" ? new URL(input, fixture.info.url) : input, init));
  vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
  const { setSettingsMode } = await import("@/lib/settings-mode");
  setSettingsMode("advanced");
  await mount();
}, 180_000);
afterAll(async () => { await act(async () => root?.unmount()); await fixture?.close(); vi.unstubAllGlobals(); });

/** Opens the shipped Settings window on the Memory page, as a fresh app start does (after a server restart: a new store and surface proof). */
async function mount() {
  const proof = await (await realFetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  if (root) { await act(async () => root.unmount()); host.remove(); }
  const { StoreProvider, useStore } = await import("@/state/store");
  const { SettingsModal } = await import("./SettingsModal");
  const { LazyOverlay } = await import("./LazyOverlay");
  let opened = false;
  function Open() {
    const { state, dispatch } = useStore();
    if (state.hydrated && !opened) { opened = true; queueMicrotask(() => dispatch({ type: "toggleAppSettings", open: true, section: "memory" })); }
    return state.appSettingsOpen ? h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: () => {}, onRetry: () => {} }, h(SettingsModal)) : null;
  }
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  // mounted as src/main.tsx mounts the app: inside StrictMode (effects run mount, cleanup, mount)
  await act(async () => root.render(h(StrictMode, null, h(StoreProvider, null, h(Open)))));
  // setup ends when the shipped Memory page is drawn (its overview card); whether the notes card is on it is the rows' question
  await until(() => Boolean(document.getElementById("memory-status-heading")), "the Settings Memory page is drawn");
  await until(() => shown("li[data-note-id]").length > 0, "the Saved notes card lists the core's notes", true);
}

it("W-LIST: the Memory page shows the core's saved notes and the saves waiting for the owner", async () => {
  expect(shown("li[data-note-id]")).toEqual(expect.arrayContaining([NOTE.forget, NOTE.stays].sort()));
  expect(shown("li[data-held-id]")).toEqual(expect.arrayContaining([HELD.keep, HELD.decline].sort()));
});

/** The 1.0.24 copy is in this folder: its schema in messages.db (server/memcore/legacy-v14.ts legacyV14Present), read beside the server. */
function legacyCopyThere() {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('memory_meta','memory_records')").get()?.n === 2; } finally { db.close(); }
}

it("W-FORGET: Forget, then Forget it, removes that note from the core and from the card; the other note stays; it is not called forgotten while the 1.0.24 copy is there", async () => {
  await press(`Forget: ${NOTE.forget}`);
  // Forget asks first: nothing is removed until "Forget it" (the design has no undo)
  const asked = Boolean(button("Forget it")) && (await core()).notes.includes(NOTE.forget);
  await press("Forget it");
  await until(() => !shown("li[data-note-id]").includes(NOTE.forget) || Boolean(card()?.querySelector('[role="alert"]')), "the forget settles", true);
  const after = await core();
  // FABLE :12457 H1 / MAIN D2: "Forgotten" only once every copy is gone; the 1.0.24 copy is wiped at every start until done (door.ts:48), no more
  const said = card()?.querySelector('[role="status"]')?.textContent ?? "";
  expect({ forgotten: after.notes.includes(NOTE.forget), stays: after.notes.includes(NOTE.stays), card: shown("li[data-note-id]").includes(NOTE.forget), asked, copy: legacyCopyThere(), said })
    .toEqual({ forgotten: false, stays: true, card: false, asked: true, copy: true, said: "Removed from your notes. Not fully forgotten yet: a copy from before this update still holds it. Murage tries to wipe it each time it starts, until it is gone." });
});

it("W-KEEP: Keep on a waiting save makes it a saved note in the core and in the card, and it no longer waits", async () => {
  await press(`Keep: ${HELD.keep}`);
  await until(() => shown("li[data-note-id]").includes(HELD.keep) || Boolean(card()?.querySelector('[role="alert"]')), "the keep settles", true);
  const after = await core();
  expect({ note: after.notes.includes(HELD.keep), waiting: after.waiting.includes(HELD.keep), card: shown("li[data-held-id]").includes(HELD.keep), shownNote: shown("li[data-note-id]").includes(HELD.keep) }).toEqual({ note: true, waiting: false, card: false, shownNote: true });
});

it("W-DECLINE: Don't keep on a waiting save removes it from the core's waiting list and writes no note", async () => {
  await press(`Don't keep: ${HELD.decline}`);
  expect(card()?.textContent).toContain("Don't keep this? Nothing will be saved.");
  // The pending save remains until the owner confirms.
  const asked = Boolean(button("Don't keep it")) && (await core()).waiting.includes(HELD.decline);
  await press("Don't keep it");
  await until(() => !shown("li[data-held-id]").includes(HELD.decline) || Boolean(card()?.querySelector('[role="alert"]')), "the decline settles", true);
  const after = await core();
  expect({ note: after.notes.includes(HELD.decline), waiting: after.waiting.includes(HELD.decline), card: shown("li[data-note-id]").includes(HELD.decline), shownWaiting: shown("li[data-held-id]").includes(HELD.decline), asked }).toEqual({ note: false, waiting: false, card: false, shownWaiting: false, asked: true });
});

// ASTRA :12518 / MAIN-RULING :12525 and :12614: a purge of the 1.0.24 copy that fails at start (a lock it cannot take, a log it cannot fold)
// stays owed and runs again only at the next start, before any turn, never while the server runs; while that failed purge is owed, a forget
// says it is still being wiped. Hold a reader over a 1.0.24 feedback row so the legacy purge cannot fold the log.
// D-A2 handles recall-view rows earlier, before the server may start (server/memory/recall-view-schema.ts).
const db = () => { const file = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); file.exec("PRAGMA busy_timeout=5000"); return file; };
function seedLegacyWords(words: string) {
  const file = db();
  try { file.prepare("INSERT INTO memory_feedback(id,bot_id,polarity,strength,correction,state,scope,created_at) VALUES('fixture-feedback','fixture-ada','-',1,?,'ignored','bot',1)").run(words); }
  finally { file.close(); }
}
/** 1.0.24's record index mid age-fill and mid retire: memory-index.db with its full-text table lexical and a row in each word table whose name
 * starts with "lexical_". lexical_age is made as the age fill makes it (server/memory/age-index.ts startStep: automerge 0, crisismerge 1999,
 * no FTS secure-delete); lexical_retired is the renamed lexical, which has FTS secure-delete on (server/memory/index.ts:298, fts-delete.ts). */
const INDEX_WORDS = [{ site: "lexical_age", table: "lexical_age", text: "The fixture logs quillwort ledgers.", term: "quillwort", gone: false }, { site: "lexical_retired", table: "lexical_retired", text: "The fixture files marjoram receipts.", term: "marjoram", gone: false }, { site: "lexical_age row 1.0.24 deleted", table: "lexical_age", text: "The fixture once kept saffronwick jars.", term: "saffronwick", gone: true }];
function seedLegacyIndex() {
  const file = new DatabaseSync(join(fixture.info.dataDir, "memory-index.db")); file.exec("PRAGMA busy_timeout=5000");
  try {
    file.exec("CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61')");
    file.exec(LEXICAL_AGE_SCHEMA); file.exec(LEXICAL_AGE_SCHEMA.replaceAll("lexical_age", "lexical_retired")); // the retired copy has the same shape
    file.exec("INSERT INTO lexical_age(lexical_age,rank) VALUES('automerge',0)"); file.exec("INSERT INTO lexical_age(lexical_age,rank) VALUES('crisismerge',1999)"); secureDeleteFts(file, "lexical_retired" as "lexical");
    for (const { table, text, term, gone } of INDEX_WORDS) { const row = file.prepare(`INSERT INTO ${table}(id,version,text) VALUES(?,?,?)`).run("nr_" + term, 1, text); // gone: deleted the way 1.0.24 deletes (age-index.ts:176)
      if (gone) file.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(row.lastInsertRowid); else file.prepare(`INSERT INTO ${table}_keys(id,version,fts_rowid) VALUES(?,?,?)`).run("nr_" + term, 1, Number(row.lastInsertRowid)); }
  } finally { file.close(); }
}
/** A reader that keeps a snapshot open, so no checkpoint can fold the log past it. */
function holdReader() { const file = db(); file.exec("BEGIN"); file.prepare("SELECT count(*) FROM memory_feedback").get(); return () => { file.exec("ROLLBACK"); file.close(); }; }
/** Where the words are: the row, and the bytes of the database file and its log; and what the core file records about the purge. */
function wordsThere(words: string) {
  const file = db(); let row = false;
  try { row = Boolean(file.prepare("SELECT 1 FROM memory_feedback WHERE correction=?").get(words)); } finally { file.close(); }
  const has = (names: string[], texts: string[]) => names.some(name => { try { const data = readFileSync(join(fixture.info.dataDir, name)); return texts.some(text => data.includes(text)); } catch { return false; } });
  const bytes = has(["messages.db", "messages.db-wal"], [words]);
  // the record index: each word table whose row text or term is still anywhere in memory-index.db or its log
  const index = INDEX_WORDS.filter(row => has(["memory-index.db", "memory-index.db-wal"], row.gone ? [row.term] : [row.text, row.term])).map(row => row.site);
  // owed: a forget made the purge owed (legacy_purge_owed); purged: it ran, emptied and folded (legacy_purged, legacy-v14.ts purgeLegacyV14)
  // the core file is memcore.db at the top of the data folder (memcore/door.ts MEMCORE_FILE, MAIN-RULING :12105)
  const core = new DatabaseSync(join(fixture.info.dataDir, "memcore.db"), { readOnly: true });
  const one = (table: string) => Boolean(core.prepare("SELECT name FROM sqlite_schema WHERE name=?").get(table)) && Boolean(core.prepare(`SELECT 1 FROM ${table} WHERE one=1`).get());
  let owed = false, purged = false;
  try { owed = one("legacy_purge_owed"); purged = one("legacy_purged"); } finally { core.close(); }
  return { row, bytes, index, owed, purged };
}
async function forgetOnCard(text: string) {
  await until(() => Boolean(button(`Forget: ${text}`)), `the card lists ${text}`, true);
  await press(`Forget: ${text}`); await press("Forget it");
  await until(() => !shown("li[data-note-id]").includes(text) || Boolean(card()?.querySelector('[role="alert"]')), "the forget settles", true);
  return card()?.querySelector('[role="status"]')?.textContent ?? "";
}
const STILL_REMOVING = "Removed from your notes. Not fully forgotten yet: a copy from before this update still holds it. Murage tries again to wipe it each time it starts.";

it("W-START: a purge that fails at start stays owed (the card says still wiping), is not run while the server runs, and the next start finishes it before any turn", async () => {
  const words = "The fixture keeps cobalt lanterns.";
  seedLegacyWords(words); seedLegacyIndex();
  console.log("SEEDED", JSON.stringify(wordsThere(words)));
  const release = holdReader();
  let said = "", held: ReturnType<typeof wordsThere>;
  try {
    await fixture.restart(); // restart 1: the purge owed by W-FORGET runs at this start and cannot fold the log past the reader
    console.log("HITS", JSON.stringify((await import("node:fs")).readdirSync(fixture.info.dataDir, { recursive: true }).flatMap((n) => { try { const d = readFileSync(join(fixture.info.dataDir, String(n))); const h = ["quillwort", "marjoram", "saffronwick"].filter((w) => d.includes(w)); return h.length || String(n).includes("memory-index") ? [[String(n), d.length, h]] : []; } catch { return []; } }))); held = wordsThere(words); // read before any forget: a forget owes the purge again (legacy-v14.ts markLegacyPurgeOwed)
    await mount();
    said = await forgetOnCard(NOTE.stays);
  } finally { release(); }
  // (1) right after restart 1 the owed mark is on disk, not recorded done, and the words are still there
  expect({ bytes: held!.bytes, index: held!.index, owed: held!.owed, purged: held!.purged }).toEqual({ bytes: true, index: ["lexical_age", "lexical_retired", "lexical_age row 1.0.24 deleted"], owed: true, purged: false });
  // and a forget now says the copy still holds it and is wiped at a start (no purge runs while the server runs)
  expect(said).toBe(STILL_REMOVING);
  // nothing holds the log now, but no purge runs while the server runs (MAIN-RULING :12614): still not recorded done with no restart (the
  // server's own log fold may carry the deleted row's bytes away meanwhile; the 1.0.24 record index is emptied only by the purge)
  await new Promise(resolve => setTimeout(resolve, 12_000));
  const { owed, purged } = wordsThere(words);
  expect({ owed, purged }).toEqual({ owed: true, purged: false });
  // (2) restart 2: the start purge runs at the open, before the server serves a turn; checked the moment the server is ready
  await fixture.restart();
  expect(wordsThere(words)).toEqual({ row: false, bytes: false, index: [], owed: true, purged: true });
}, 180_000);
