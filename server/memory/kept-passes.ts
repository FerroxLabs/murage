// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A kept owner turn's notebook pass, read from its rows (DESIGN-TURNKEEP-R8, forgotten-phrases.ts FORGET_KEPT_KEY): which line of which file
// it takes. One rule for the running server (forget-one.ts runKeptPasses) and for the step back to 1.0.25 (installation-memory-downgrade.ts).
import { DATA_DIR } from "../config.ts";
import { memcoreOn, openMemcore } from "../memcore/door.ts";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { relative, sep } from "node:path";
import { notebookFolderBot, notebookFileId, notebookFiles, forgetNotebookLines, canReadNotebooks, workspacesDiskEmpty } from "../workspace.ts";
import { rescueReport } from "./rescue-copies.ts";
import { removeProjectUpdateCopy } from "../project-update-copy.ts";
import { hasForgetRows, deleteKept, deleteOwed, ensureForgetTables, FORGET_OWED_KEY, FORGET_OWED, forgetRows, holdsPhraseDigest, type PhraseDigest, holdsDigest, keptRows, type KeptRow } from "./forgotten-phrases.ts";
import { recordLines } from "./word-sequence.ts";
import { readdirSync } from "node:fs";
import { rootsFor } from "../data-roots.ts";
import { forgottenLineKey, lineKeyed } from "./line-keys.ts";
import { botLinesCleaned, holdsHeldLine, nothingOwedAt, owedBotLines, requiredBotFiles } from "./restore.ts";

export type KeptMatch = { digest: string; units: number; kind: number };
export const KEPT_WORD = 0, KEPT_PHRASE = 1, KEPT_LINE_KEY = 2, KEPT_OWNER_LINE = 3;
const digestOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
// keyed by the file's path inside the data folder, never the absolute path: a folder restored at another path keeps its owner rows (Astra :35745)
export const ownerLineDigest = (dataDir: string, file: string, line: string) => `${digestOf(relative(dataDir, file).split(sep).join("/"))}:${digestOf(line)}`;
export function keptMatcher(rows: readonly KeptRow[]) {
  const words = rows.filter(row => row.kind === KEPT_WORD), phrases = rows.filter(row => row.kind === KEPT_PHRASE), keys = new Set(rows.filter(row => row.kind === KEPT_LINE_KEY).map(row => row.digest));
  const keyed = holdsHeldLine(new Set(rows.filter(row => row.kind === KEPT_LINE_KEY && row.pass.includes(":tool-")).map(row => row.digest))), quotes = [...keys].some(key => /^(text|words):/.test(key)) && recordLines(keys);
  return (line: string, file: string, index: number, lines: string[]) =>
    (words.length > 0 && holdsDigest(words, line)) || (keys.size > 0 && (lineKeyed(line, keys) || keyed(line)))
    || phrases.some(row => { for (let at = 0; at + row.units <= line.length; at++) if (digestOf(line.slice(at, at + row.units)) === row.digest) return true; return false; })
    || (quotes && quotes.edit(line, file, index, lines));
}
/** THE RULE: a pass of `run` takes a line it matches unless an owner row of that file and line, in `mine`, is newer than the pass. */
export function keptRule(dataDir: string, mine: readonly KeptRow[], run: readonly KeptRow[]): ReturnType<typeof keptMatcher> {
  const passes = new Map<number, ReturnType<typeof keptMatcher>>();
  const owner = new Map(mine.filter(row => row.kind === KEPT_OWNER_LINE).map(row => [row.digest, row.seq] as const));
  return (line, file, index, lines) => {
    const seq = owner.get(ownerLineDigest(dataDir, file, line)) ?? 0;
    const match = passes.get(seq) ?? keptMatcher(run.filter(row => row.seq >= seq));
    passes.set(seq, match);
    return match(line, file, index, lines);
  };
}
let cleaned = false;
/** This step back took lines out of a notebook, or may have: a stop after that never says that nothing was changed. */
export const notebooksCleaned = (): boolean => cleaned;
/** The lines a Settings Forget still owes every bot's notebook. */
export function pendingNotebookKeys(db: DatabaseSync): Set<string> {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_tombstones'").get()) return new Set();
  return new Set(db.prepare("SELECT content_hash AS h FROM memory_tombstones WHERE target_type='import' AND reason='notebook-pending'").all().map(row => String(row.h)));
}
// A rescue inventory alone (units 0) can precede a refused press. Only a committed press owes project removal.
const rescueCopy = "bot_id='' AND digest='rescue-copy'";
export function projectRemovalOwed(db: DatabaseSync) {
  return hasForgetRows(db, FORGET_OWED, rescueCopy + " AND units=1") ||
    (hasForgetRows(db, FORGET_OWED, rescueCopy) && pendingNotebookKeys(db).size > 0);
}
function commitProjectRemoval(db: DatabaseSync) {
  if (!hasForgetRows(db, FORGET_OWED, rescueCopy + " AND units=0")) return;
  ensureForgetTables(db);
  db.prepare("UPDATE transcript_index_state SET done=1 WHERE name=?||json_array('','rescue-copy')").run(FORGET_OWED_KEY);
}
export function finishProjectCopy(db: DatabaseSync, dataDir: string, allowLocked = false) {
  if (!projectRemovalOwed(db)) return;
  // Adopt a previous build's pending request before its last notebook can finish.
  commitProjectRemoval(db);
  try { removeProjectUpdateCopy(dataDir); }
  catch (error) { if (allowLocked) return; throw error; }
  if (!rescueReport(dataDir)) deleteOwed(db, rescueCopy);
}
// One row per bot and press. Only digests go into the row, in the file that commits the deletion.
const PASS = "notebook_pass:", SEEN = "notebook_seen:", REQUIRED = "notebook_required:";
type Pass = { bot: string; scope?: string; keys: string[]; files: string[]; epoch: number; copies?: string; exact?: PhraseDigest["exact"] };
const saved = (db: DatabaseSync, prefix: string) => db.prepare("SELECT name FROM transcript_index_state WHERE name GLOB ?").all(prefix + "*").map(r => String(r.name));
export function rememberNotebook(db: DatabaseSync, bot: string, file: string, missing = false) {
  const id = notebookFileId(file), name = SEEN + bot + ":" + id;
  // Seeding an absent notebook would let a retry acknowledge the seed instead of the missing file.
  if (db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(name)) return false;
  if (missing) return !db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(REQUIRED + bot + ":" + id) &&
      !owedBotLines(db, true).get(bot)?.has("file:" + id) &&
      !notebookPasses(db).some(pass => pass.bot === bot && pass.files.includes(id));
  db.prepare("INSERT OR IGNORE INTO transcript_index_state VALUES(?,0,0,0)").run(name);
  return true;
}
export function expectedFiles(db: DatabaseSync, bot: string, capture = false) {
  const seen = SEEN + bot + ":", prefix = REQUIRED + bot + ":";
  const required = new Set(saved(db, prefix).map(name => name.slice(prefix.length)));
  for (const id of [...notebookFiles(bot), ...saved(db, seen).map(name => name.slice(seen.length))]) {
    if (capture && !id.startsWith("topic:") && !required.has(id)) db.prepare("INSERT OR IGNORE INTO transcript_index_state VALUES(?,0,0,0)").run(prefix + id);
    required.add(id);
  }
  return [...required];
}
// Keep only unread paths. Every encounter owes a fresh read, even after an earlier rewrite.
const topics = (bot: string) => "notebook_topic:" + bot + ":";
export function topicProgress(db: DatabaseSync, bot: string, scopes: string[], files = expectedFiles(db, bot, true)) {
  const required = new Set(files);
  const prefixes = [...new Set(scopes)].map(scope => topics(bot) + scope + ":");
  for (const prefix of prefixes) {
    for (const row of db.prepare("SELECT name FROM transcript_index_state WHERE done=0 AND name GLOB ?").all(prefix + "*"))
      required.add(String(row.name).slice(prefix.length));
  }
  const topic = (id: string, clean: boolean) => {
    const change = db.prepare(clean ? "DELETE FROM transcript_index_state WHERE name=?" :
      "INSERT INTO transcript_index_state VALUES(?,0,0,0) ON CONFLICT(name) DO UPDATE SET done=0");
    for (const prefix of prefixes) change.run(prefix + id);
  };
  for (const id of files) if (id.startsWith("topic:")) topic(id, false);
  return { required: [...required], topic };
}
export function topicScopes(db: DatabaseSync, bot: string, prefix: string) {
  return [...new Set(saved(db, topics(bot) + prefix).map(name => name.slice(topics(bot).length).split(":")[0]!))];
}
export function passProgress(db: DatabaseSync, pass: Pass) {
  return topicProgress(db, pass.bot, [pass.scope ?? "record-" + pass.epoch], pass.files);
}
export function toolProgress(db: DatabaseSync, bot: string, files: string[]) {
  const scopes = files.filter(id => id.startsWith("tool-"));
  return topicProgress(db, bot, scopes.length ? scopes : ["tool-legacy"], files.filter(id => !id.startsWith("tool-")));
}
export function releaseTopics(db: DatabaseSync, bot: string) {
  if (!db.prepare("SELECT 1 FROM transcript_index_state WHERE name GLOB ? LIMIT 1").get(topics(bot) + "*")) return;
  if (keptRows(db).some(row => row.bot === bot) || owedBotLines(db, true).has(bot) ||
      db.prepare("SELECT 1 FROM " + forgetRows(db, FORGET_OWED) + " WHERE bot_id IN (?, '*') LIMIT 1").get(bot) ||
      notebookPasses(db).some(pass => pass.bot === bot)) return;
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(topics(bot) + "*");
}
export function releaseFiles(db: DatabaseSync, bot: string) {
  releaseTopics(db, bot);
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(REQUIRED + bot + ":*");
}
export function markNotebooks(db: DatabaseSync, bots: string[], keys: string[], epoch: number, core?: DatabaseSync, requester?: string, exact?: PhraseDigest["exact"], scope?: string) {
  if (!core) commitProjectRemoval(db);
  if (!keys.length && !exact) return;
  nothingOwedAt.delete(db);
  const mark = (pass: Pass) => {
    const name = JSON.stringify({ ...pass, exact, scope });
    if (core) core.prepare("INSERT OR IGNORE INTO forgotten_ids(kind,id) VALUES('notebook',?)").run(name);
    else db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,?,0)").run(PASS + name, epoch);
  };
  if (core) mark({ bot: "", keys, files: [], epoch, copies: requester ?? "*" });
  const emptyMount = workspacesDiskEmpty();
  let count = 0;
  for (const bot of bots) {
    const files = expectedFiles(db, bot);
    if (files.length || emptyMount) { mark({ bot, keys, files, epoch }); count++; }
  }
  if (!count && !core) complete(db, epoch);
}
export const recordEpoch = (pass: string) => Number(/:record-(\d+)$/.exec(pass)?.[1]);
export function complete(db: DatabaseSync, epoch: number) {
  if (keptRows(db).some(row => recordEpoch(row.pass) === epoch)) return;
  db.prepare("UPDATE memory_tombstones SET reason='notebook-complete' WHERE target_type='import' AND reason='notebook-pending' AND epoch=? AND NOT EXISTS (SELECT 1 FROM transcript_index_state WHERE name GLOB 'notebook_pass:*' AND cursor=?)").run(epoch, epoch);
}
function recordPasses(db: DatabaseSync): Pass[] {
  return saved(db, PASS).map(name => JSON.parse(name.slice(PASS.length)) as Pass);
}
export function notebookPasses(db: DatabaseSync): Pass[] {
  const passes = recordPasses(db);
  if (memcoreOn()) for (const row of openMemcore(DATA_DIR).database.prepare("SELECT id FROM forgotten_ids WHERE kind='notebook'").all()) passes.push(JSON.parse(String(row.id)) as Pass);
  return passes;
}
export function stillOwed(db: DatabaseSync, pass: Pass) {
  return db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(PASS + JSON.stringify(pass));
}
export function retireNotebook(db: DatabaseSync, pass: Pass) {
  const name = JSON.stringify(pass);
  if (!pass.epoch) openMemcore(DATA_DIR).database.prepare("DELETE FROM forgotten_ids WHERE kind='notebook' AND id=?").run(name);
  else {
    db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(PASS + name);
    complete(db, pass.epoch);
  }
  if (pass.bot) releaseTopics(db, pass.bot);
}
export const EARLIER_WRITER = "notebook_writer:";
type WriterFilter = (line: string, file: string, index: number, lines: string[]) => boolean | string;
export const priorWriters = new Map<string, () => WriterFilter>();
export const missingWriters = new Map<string, () => WriterFilter>();
export function removeNotebookPasses(db: DatabaseSync, bot: string) {
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(topics(bot) + "*");
  releaseFiles(db, bot);
  db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(EARLIER_WRITER + bot);
  priorWriters.delete(bot);
  missingWriters.delete(bot);
  for (const pass of notebookPasses(db)) if (pass.bot === bot || pass.copies === bot) retireNotebook(db, pass);
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB ?").run(SEEN + bot + ":*");
  db.prepare("DELETE FROM transcript_index_state WHERE name GLOB 'forgotten_requester_1026:*' AND json_extract(substr(name,length('forgotten_requester_1026:')+1),'$[2]')=?").run(bot);
  const epochs = new Set(keptRows(db).filter(row => row.bot === bot).map(row => recordEpoch(row.pass)).filter(Number.isFinite));
  deleteKept(db, { bot });
  for (const epoch of epochs) complete(db, epoch);
  deleteOwed(db, "bot_id=?", bot);
}
// Older marks predate the editor guard. Withhold the text but never infer permission to delete a later edit.
function earlierRequests(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_tombstones'").get()) return [];
  const waiting = new Set(keptRows(db).map(row => recordEpoch(row.pass)));
  return db.prepare("SELECT id,epoch,content_hash AS h FROM memory_tombstones WHERE target_type='import' AND reason='notebook-pending' AND epoch NOT IN (SELECT cursor FROM transcript_index_state WHERE name GLOB 'notebook_pass:*')").all().filter(row => !waiting.has(Number(row.epoch)));
}
export function unscopedKeys(db: DatabaseSync): Set<string> {
  return new Set(earlierRequests(db).map(row => String(row.h)));
}
// The owner reviewed these older files. Never apply the decision to a current writer or file pass.
export function closeNotebookReview(db: DatabaseSync) {
  for (const row of earlierRequests(db))
    db.prepare("UPDATE memory_tombstones SET reason='notebook-complete' WHERE id=?").run(row.id);
  db.exec("UPDATE transcript_index_state SET skipped=0 WHERE name GLOB 'forgotten_requester_1026:*' AND skipped=1 AND done=0; DELETE FROM transcript_index_state WHERE name='notebook_review'");
  nothingOwedAt.delete(db);
}
export function owedNotebookLine(db: DatabaseSync, bot: string) {
  const writer = (priorWriters.get(bot) ?? missingWriters.get(bot))?.();
  const words = db.prepare("SELECT digest,units FROM " + forgetRows(db, FORGET_OWED) + " WHERE bot_id IN (?, '*')").all(bot) as { digest: string; units: number }[];
  const epoch = db.prepare("SELECT deletion_epoch AS v FROM memory_meta WHERE id=1").get()?.v;
  if (!words.length && epoch !== undefined && nothingOwedAt.get(db) === Number(epoch)) return writer;
  const owed = owedBotLines(db), pending = unscopedKeys(db), passes = notebookPasses(db);
  if (!owed.size && !pending.size && !passes.length && epoch !== undefined && !db.isTransaction) nothingOwedAt.set(db, Number(epoch));
  const phrases: PhraseDigest[] = [];
  for (const pass of passes) if (pass.bot === bot) {
    for (const key of pass.keys) pending.add(key);
    if (pass.exact) phrases.push({ exact: pass.exact, folded: [] });
  }
  const own = owed.get(bot);
  if (!words.length && !own && !pending.size && !phrases.length) return writer;
  const held = own && holdsHeldLine(own), record = recordLines(pending);
  return (line: string, file: string, index: number, lines: string[]) => {
    if (words.length && (holdsDigest(words, line) || words.some(row => !row.units && row.digest === forgottenLineKey(line)))) return true;
    if (held?.(line) || phrases.some(phrase => holdsPhraseDigest(line, phrase))) return true;
    const edit = record.edit(line, file, index, lines);
    if (!writer || edit === true) return edit;
    const prior = writer(line, file, index, lines);
    if (typeof edit === "string" && typeof prior === "string") return true;
    return prior === false ? edit : prior;
  };
}
/** Every bot with a notebook in the folder. Throws when the folder is there but cannot be reached (a link to a disk that is not connected, no
 *  permission, not a folder): that is never "no notebooks". */
export function notebookBots(dataDir: string): string[] {
  const root = rootsFor(dataDir).rootFor("workspaces");
  return root.state === "absent" ? [] : [...new Set(readdirSync(root.canonical).flatMap(name => notebookFolderBot(name) ?? []))];
}

const hasIndex = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_index_state'").get();
export function notebookReviewNeeded(db: DatabaseSync) {
  if (!hasIndex(db)) return pendingNotebookKeys(db).size > 0;
  return unscopedKeys(db).size > 0 || !!db.prepare("SELECT 1 FROM transcript_index_state WHERE (name GLOB 'forgotten_requester_1026:*' AND skipped=1 AND done=0) OR name='notebook_review' LIMIT 1").get();
}

// A stopped installation can be somewhere other than DATA_DIR. Never read a running core or seed its inventory here.
function* offlinePasses(db: DatabaseSync, dataDir: string) {
  if (!hasIndex(db)) return;
  const rows = keptRows(db), passes = recordPasses(db), tool = owedBotLines(db, true);
  const bots = new Set([...passes.map(p => p.bot), ...tool.keys(), ...rows.filter(r => r.kind !== KEPT_OWNER_LINE).map(r => r.bot)]);
  for (const bot of bots) {
    const mine = rows.filter(row => row.bot === bot), run = mine.filter(row => row.kind !== KEPT_OWNER_LINE);
    const required = new Set<string>(), keys = new Set<string>();
    for (const pass of passes) if (pass.bot === bot) {
      for (const file of pass.files) required.add(file);
      // A kept turn owns this pass. Matching it a second time without its sequence would erase an editor save.
      if (!run.some(row => recordEpoch(row.pass) === pass.epoch)) for (const key of pass.keys) keys.add(key);
    }
    const held = tool.get(bot);
    if (held) for (const file of requiredBotFiles(held)) if (!file.startsWith("tool-")) required.add(file);
    for (const prefix of [REQUIRED + bot + ":", SEEN + bot + ":"])
      for (const name of saved(db, prefix)) required.add(name.slice(prefix.length));
    for (const name of saved(db, topics(bot))) required.add(name.slice(name.indexOf(":", topics(bot).length) + 1));
    const kept = keptRule(dataDir, mine, run), record = recordLines(keys);
    const matchTool = held && !run.some(row => row.pass.includes(":tool-")) && holdsHeldLine(held);
    const match: WriterFilter = (line, file, i, lines) =>
      (matchTool && matchTool(line)) || record.edit(line, file, i, lines) || kept(line, file, i, lines);
    yield { bot, required, match };
  }
}
export function owedNotebooksReachable(db: DatabaseSync, dataDir: string): boolean {
  try {
    for (const { bot, required } of offlinePasses(db, dataDir))
      if (workspacesDiskEmpty(dataDir) || !canReadNotebooks(bot, dataDir, required)) return false;
    return true;
  } catch { return false; }
}
export function finishCutOffNotebookForgets(db: DatabaseSync, dataDir: string): boolean {
  finishProjectCopy(db, dataDir);
  return sweepOfflineNotebooks(db, dataDir);
}
function sweepOfflineNotebooks(db: DatabaseSync, dataDir: string): boolean {
  for (const { bot, required, match } of offlinePasses(db, dataDir)) {
    const pass = forgetNotebookLines([bot], [], { match, dataDir, required: [...required] });
    if (pass.removed || !pass.complete) cleaned = true;
    if (!pass.complete) return false;
  }
  return true;
}

// Only the receiving installation knows which of its files a local press still owes.
// Keep writer rows until startup can verify their exit. An unscoped request still needs review.
export function finishRestoredNotebooks(db: DatabaseSync, dataDir: string) {
  if (!hasIndex(db)) return;
  if (!owedNotebooksReachable(db, dataDir) || !sweepOfflineNotebooks(db, dataDir)) throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
  for (const pass of recordPasses(db)) {
    db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(PASS + JSON.stringify(pass));
    complete(db, pass.epoch);
  }
  for (const [bot, keys] of owedBotLines(db, true)) botLinesCleaned(db, bot, keys);
}

// The caller commits this only after every step succeeded. A retry of a refused step still needs the file list.
// `keepTurns`: the older release runs a kept turn's pass itself, and the engine of that turn may still be writing. Those rows stay for it.
export function retireSweptPasses(db: DatabaseSync, keepTurns = false) {
  if (!hasIndex(db)) return;
  for (const [bot, keys] of owedBotLines(db, true)) botLinesCleaned(db, bot, keys);
  if (!keepTurns) { deleteKept(db, {}); db.exec("DELETE FROM transcript_index_state WHERE name GLOB 'notebook_writer:*'"); }
  db.exec("DELETE FROM transcript_index_state WHERE name GLOB 'notebook_pass:*' OR name GLOB 'notebook_required:*' OR name GLOB 'notebook_topic:*'");
  if (pendingNotebookKeys(db).size) db.exec("UPDATE memory_tombstones SET reason='notebook-complete' WHERE target_type='import' AND reason='notebook-pending'");
}
