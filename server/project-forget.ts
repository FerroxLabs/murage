// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { holdsForgottenPhrase } from "./memory/forgotten-phrases.ts";

const tableExists = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

/** MAIN :32095 (option A): the step back drops project_forget_clock, so it first writes the cut to this data-folder file:
 * a format version and one time, never words, ids or titles. The next update takes the later of file and table. */
const cutFile = (dataDir: string) => join(dataDir, "project-forget-cut.json");

/** The saved cut, undefined when there is no file, "unreadable" for anything else that is not exactly version 1 and a time. */
export function readProjectForgetCutFile(dataDir: string): number | "unreadable" | undefined {
  const path = cutFile(dataDir);
  try { lstatSync(path); } catch (error) { if ((error as { code?: unknown }).code === "ENOENT") return undefined; return "unreadable"; }
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; at?: unknown };
    return saved.version === 1 && Number.isSafeInteger(saved.at) && Number(saved.at) >= 0 ? Number(saved.at) : "unreadable";
  } catch { return "unreadable"; }
}

/** Before the step back drops the clock: write the cut atomically. Throws when it cannot be written; the caller stops before any change.
 * A cut still owed (Infinity) or an unreadable earlier file is saved as now: more hidden, never less. */
export function saveProjectForgetCutForDowngrade(dataDir: string, cut: number): void {
  const prior = readProjectForgetCutFile(dataDir);
  const at = Math.max(Number.isFinite(cut) ? cut : Date.now(), prior === "unreadable" ? Date.now() : prior ?? -1);
  if (at < 0) return;
  writeFileAtomic(cutFile(dataDir), `${JSON.stringify({ version: 1, at })}\n`, { syncDir: true });
}

/** The saved cut beside this database file (none for an in-memory database). */
function savedCutBeside(db: DatabaseSync): number | "unreadable" | undefined {
  const location = (db as unknown as { location(): string | null }).location();
  return location ? readProjectForgetCutFile(dirname(location)) : undefined;
}

export function initializeProjectForgetClock(db: DatabaseSync): void {
  // One write frame: the table and the cut the step back saved land together, so a stop between them never leaves an empty clock.
  beginWrite(db, "project_forget_clock_init");
  try {
    if (!tableExists(db, "project_forget_clock")) {
      db.exec("CREATE TABLE project_forget_clock (id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER NOT NULL)");
    }
    // The cut a step back saved: the later of file and table wins. An unreadable file while the clock holds no time yet (the update) cuts at now.
    const saved = savedCutBeside(db);
    if (saved === "unreadable") { if (!db.prepare("SELECT 1 FROM project_forget_clock WHERE id=1").get()) setProjectForgetClock(db, Date.now()); }
    else if (saved !== undefined) setProjectForgetClock(db, saved);
    endWrite(db, "project_forget_clock_init");
  } catch (error) {
    // undoWrite does nothing to a transaction that already rolled back (disk full); rethrow the error unmasked
    undoWrite(db, "project_forget_clock_init");
    throw error;
  }
  // Old phrase stamps are note sequences. Existing prose predates this first trustworthy clock reading.
  if (!db.prepare("SELECT 1 FROM project_forget_clock WHERE id=1").get()
    && tableExists(db, "forgotten_phrases") && db.prepare("SELECT 1 FROM forgotten_phrases LIMIT 1").get()) {
    const bots = db.prepare("SELECT DISTINCT bot_id FROM forgotten_phrases").all();
    noteProjectForget(db, text => bots.some(bot => holdsForgottenPhrase(db, String(bot.bot_id), text)));
  }
}

export function noteProjectForget(db: DatabaseSync, matches?: (text: string) => boolean): void {
  // Publish the cut last so an interrupted upgrade retries every unmarked card.
  if (matches && tableExists(db, "project_work_items")) staleMatchingCards(db, matches);
  setProjectForgetClock(db, Date.now());
}

function setProjectForgetClock(db: DatabaseSync, at: number): void {
  db.prepare("INSERT INTO project_forget_clock VALUES(1,?) ON CONFLICT(id) DO UPDATE SET at=max(at,excluded.at)").run(at);
}

function staleMatchingCards(db: DatabaseSync, matches: (text: string) => boolean): void {
  // Cards have per-row stale flags. Match decoded values, including quoted paths.
  const cards = db.prepare(`SELECT id, title, description, reason, waiting_on,
    (SELECT group_concat(atom,char(10)) FROM json_tree(needs) WHERE type='text') AS needs,
    (SELECT group_concat(atom,char(10)) FROM json_tree(touches) WHERE type='text') AS touches
    FROM project_work_items WHERE stale=0`);
  const stale = db.prepare("UPDATE project_work_items SET stale=1 WHERE id=?");
  for (const { id, ...fields } of cards.all()) {
    if (Object.values(fields).some(value => typeof value === "string" && matches(value))) stale.run(id);
  }
}

export function projectForgetCut(db: DatabaseSync): number {
  if (tableExists(db, "forget_owed") && db.prepare("SELECT 1 FROM forget_owed WHERE bot_id<>'' LIMIT 1").get()) return Infinity;
  const clock = tableExists(db, "project_forget_clock");
  let words = clock ? db.prepare("SELECT at FROM project_forget_clock WHERE id=1").get()?.at : undefined;
  // No clock time yet: a read-only start after a step back never ran the update (database.ts skips the initializers), so the saved cut counts here
  if (words === undefined) { const saved = savedCutBeside(db); if (saved !== undefined) words = saved === "unreadable" ? Date.now() : saved; }
  if (words === undefined && tableExists(db, "forgotten_phrases") && db.prepare("SELECT 1 FROM forgotten_phrases LIMIT 1").get()) return Infinity;
  const source = tableExists(db, "memory_tombstones")
    ? db.prepare("SELECT max(created_at) AS at FROM memory_tombstones WHERE reason='owner-forget'").get()?.at : undefined;
  return Math.max(Number(words ?? -1), Number(source ?? -1));
}
