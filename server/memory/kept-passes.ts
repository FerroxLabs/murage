// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A kept owner turn's notebook pass, read from its rows (DESIGN-TURNKEEP-R8, forgotten-phrases.ts FORGET_KEPT_KEY): which line of which file
// it takes. One rule for the running server (forget-one.ts runKeptPasses) and for the step back to 1.0.25 (installation-memory-downgrade.ts).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { relative, sep } from "node:path";
import { rootsFor } from "../data-roots.ts";
import { forgetNotebookLines, notebookFolderBot, workspacesDiskEmpty } from "../workspace.ts";
import { holdsDigest, keptRows, type KeptRow } from "./forgotten-phrases.ts";
import { recordLines } from "./word-sequence.ts";
import { forgottenLineKey } from "./line-keys.ts";
import { botLinesCleaned, holdsHeldLine, nothingOwedAt, owedBotLines } from "./restore.ts";

export type KeptMatch = { digest: string; units: number; kind: number };
export const KEPT_WORD = 0, KEPT_PHRASE = 1, KEPT_LINE_KEY = 2, KEPT_OWNER_LINE = 3;
const digestOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
// keyed by the file's path inside the data folder, never the absolute path: a folder restored at another path keeps its owner rows (Astra :35745)
export const ownerLineDigest = (dataDir: string, file: string, line: string) => `${digestOf(relative(dataDir, file).split(sep).join("/"))}:${digestOf(line)}`;
export function keptMatcher(rows: readonly KeptMatch[]): (line: string) => boolean {
  const words = rows.filter(row => row.kind === KEPT_WORD), phrases = rows.filter(row => row.kind === KEPT_PHRASE), keys = new Set(rows.filter(row => row.kind === KEPT_LINE_KEY).map(row => row.digest));
  return line => (words.length > 0 && holdsDigest(words, line)) || (keys.size > 0 && keys.has(forgottenLineKey(line) ?? ""))
    || phrases.some(row => { for (let at = 0; at + row.units <= line.length; at++) if (digestOf(line.slice(at, at + row.units)) === row.digest) return true; return false; });
}
/** THE RULE: a pass of `run` takes a line it matches unless an owner row of that file and line, in `mine`, is newer than the pass. */
export function keptRule(dataDir: string, mine: readonly KeptRow[], run: readonly KeptRow[]): (line: string, file: string) => boolean {
  const passes = [...new Set(run.map(row => row.pass))].map(pass => { const rows = run.filter(row => row.pass === pass); return { seq: Math.max(...rows.map(row => row.seq)), holds: keptMatcher(rows) }; });
  const owner = new Map(mine.filter(row => row.kind === KEPT_OWNER_LINE).map(row => [row.digest, row.seq] as const));
  return (line, file) => passes.some(pass => pass.holds(line) && !((owner.get(ownerLineDigest(dataDir, file, line)) ?? 0) > pass.seq));
}
let cleaned = false;
/** This step back took lines out of a notebook, or may have: a stop after that never says that nothing was changed. */
export const notebooksCleaned = (): boolean => cleaned;
function sweep(dataDir: string, bots: readonly string[], match: (line: string, file: string, index: number, lines: string[]) => boolean | string): boolean {
  const pass = forgetNotebookLines(bots, [], { match, dataDir });
  if (pass.removed || !pass.complete) cleaned = true;
  return pass.complete;
}
/** Every pass still in the file, on the notebooks of a data folder whose app is closed (the caller holds its lease). It deletes no
 *  row: the step back does, once it went through. False: a notebook could not be read or saved. */
export function sweepKeptPasses(db: DatabaseSync, dataDir: string): boolean {
  const rows = keptRows(db);
  let complete = true;
  for (const bot of new Set(rows.filter(row => row.kind !== KEPT_OWNER_LINE).map(row => row.bot))) {
    const mine = rows.filter(row => row.bot === bot);
    if (!sweep(dataDir, [bot], keptRule(dataDir, mine, mine.filter(row => row.kind !== KEPT_OWNER_LINE)))) complete = false;
  }
  return complete;
}
/** The lines a Settings Forget still owes every bot's notebook. */
function pendingNotebookKeys(db: DatabaseSync): Set<string> {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_tombstones'").get()) return new Set();
  return new Set(db.prepare("SELECT content_hash AS h FROM memory_tombstones WHERE target_type='import' AND reason='notebook-pending'").all().map(row => String(row.h)));
}
/** What a Forget still owes this bot's notebook, for the prompt: a notebook its pass could not write still holds the forgotten lines, so they are
 *  left out until a later pass takes them out of the file. Undefined: nothing is owed. Every prompt asks, and the rows of finished Forgets stay, so
 *  "nothing is owed to any bot" is kept until the next Forget: each one raises the deletion epoch in the commit that writes what it owes. */
export function owedNotebookLine(db: DatabaseSync, bot: string) {
  const epoch = db.prepare("SELECT deletion_epoch AS v FROM memory_meta WHERE id=1").get()?.v;
  if (epoch !== undefined && nothingOwedAt.get(db) === Number(epoch)) return undefined;
  const owed = owedBotLines(db), pending = pendingNotebookKeys(db);
  // never from inside a transaction: what it has not written yet, or takes back, is not known
  if (!owed.size && !pending.size && epoch !== undefined && !db.isTransaction) nothingOwedAt.set(db, Number(epoch));
  const own = owed.get(bot);
  if (!own && !pending.size) return undefined;
  const held = own && holdsHeldLine(own), record = recordLines(pending);
  return (line: string, file?: string, index = 0, lines = [line]) => held?.(line) || record.edit(line,file,index,lines);
}
/** Every bot with a notebook in the folder. Throws when the folder is there but cannot be reached (a link to a disk that is not connected, no
 *  permission, not a folder): that is never "no notebooks". */
function notebookBots(dataDir: string): string[] {
  const root = rootsFor(dataDir).rootFor("workspaces");
  return root.state === "absent" ? [] : [...new Set(readdirSync(root.canonical).flatMap(name => notebookFolderBot(name) ?? []))];
}
/** Before a step back's first write: every notebook its passes below will clean can be read. Nothing is written. `kept`: the kept turns' passes run too. */
export function owedNotebooksReachable(db: DatabaseSync, dataDir: string, kept = false): boolean {
  try {
    const pending = pendingNotebookKeys(db).size > 0;
    const bots = [...owedBotLines(db).keys(), ...(kept ? keptRows(db).filter(row => row.kind !== KEPT_OWNER_LINE).map(row => row.bot) : []), ...(pending ? notebookBots(dataDir) : [])];
    if ((pending || bots.length) && workspacesDiskEmpty(dataDir)) return false;
    return forgetNotebookLines(bots, [], { match: () => false, dataDir }).complete;
  } catch { return false; }
}
/** A Forget cut off between its commit and its notebook pass left a mark, and the forgotten words in the bots' notebooks. This version's start
 *  runs that pass (settings.ts finishNotebookForgetsAtStart); no release before 1.0.27 does, and its bots would read the words again. So a step
 *  back runs it, on the same lines, while the app is closed. No mark: nothing is read or written. False: a notebook could not be read or
 *  saved; its mark stays. */
export function finishCutOffNotebookForgets(db: DatabaseSync, dataDir: string): boolean {
  const owed = owedBotLines(db), pending = pendingNotebookKeys(db);
  let complete = true;
  for (const [bot, keys] of owed) {
    if (sweep(dataDir, [bot], holdsHeldLine(keys))) botLinesCleaned(db, bot, keys);
    else complete = false;
  }
  if (pending.size) {
    if (sweep(dataDir, notebookBots(dataDir), recordLines(pending).edit)) db.exec("UPDATE memory_tombstones SET reason='notebook-complete' WHERE target_type='import' AND reason='notebook-pending'");
    else complete = false;
  }
  return complete;
}
