// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A kept owner turn's notebook pass, read from its rows (DESIGN-TURNKEEP-R8, forgotten-phrases.ts FORGET_KEPT_KEY): which line of which file
// it takes. One rule for the running server (forget-one.ts runKeptPasses) and for the step back to 1.0.25 (installation-memory-downgrade.ts).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { relative, sep } from "node:path";
import { forgetNotebookLines } from "../workspace.ts";
import { holdsDigest, keptRows, type KeptRow } from "./forgotten-phrases.ts";
import { forgottenLineKey } from "./line-keys.ts";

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
/** Every pass still in the file, on the notebooks of a data folder whose app is closed (the caller holds its lease). It deletes no
 *  row: the step back does, once it went through. False: a notebook could not be read or saved. */
export function sweepKeptPasses(db: DatabaseSync, dataDir: string): boolean {
  const rows = keptRows(db);
  let complete = true;
  for (const bot of new Set(rows.filter(row => row.kind !== KEPT_OWNER_LINE).map(row => row.bot))) {
    const mine = rows.filter(row => row.bot === bot);
    const pass = forgetNotebookLines([bot], [], { match: keptRule(dataDir, mine, mine.filter(row => row.kind !== KEPT_OWNER_LINE)), dataDir });
    if (pass.failed !== undefined || !pass.complete) complete = false;
  }
  return complete;
}
