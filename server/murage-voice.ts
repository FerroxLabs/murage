// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one definition of a Murage-voice row (LINEAGE-DESIGN-S6 rule 1): a row Murage writes in its own voice, never a turn's engine. It is
// stamped with the murage-line.ts marker, carries actorKind "murage" or a `murage` offer, or is a lifecycle card (routine.run, goal.run).
// isEngineOutput (message-db.ts) and every reader (the reader door, bot-read.ts) call this; a legacy row classifies by its stored JSON, so
// nothing is backfilled. A bot never reads such a row's words: the door shows it only as its fixed-copy projection, or not at all.

/** Murage's own kinds of row: a routine's lifecycle card and a team goal's receipt. */
export const MURAGE_KINDS: ReadonlySet<string> = new Set(["routine.run", "goal.run"]);

/** A report Murage wrote for the owner to read and answer (a routine's sources, the morning paper, its drafts): bot text that carries both
 * marks. The marker says who wrote it, so it is no engine's output (isEngineOutput); it is not a notice, so bots read it like a reply. */
export function isMurageReport(json: unknown): boolean {
  if (!json || typeof json !== "object") return false;
  const row = json as { murageLine?: unknown; notTurnInput?: unknown; role?: unknown; kind?: unknown };
  return row.murageLine === true && row.notTurnInput === true && row.role === "bot" && row.kind === "text";
}

/** Whether a stored or in-memory row (its parsed JSON) is Murage-voice. Pure; any shape is accepted and judged by its fields. */
export function isMurageVoice(json: unknown): boolean {
  if (!json || typeof json !== "object") return false;
  const row = json as { murageLine?: unknown; actorKind?: unknown; murage?: unknown; kind?: unknown };
  if (row.murageLine === true && !isMurageReport(json)) return true;
  if (row.actorKind === "murage") return true;
  if (row.murage !== undefined && row.murage !== null && row.murage !== false) return true;
  return typeof row.kind === "string" && MURAGE_KINDS.has(row.kind);
}

/** Whether Murage itself wrote the row, readable by bots or not. Such a row is never an engine's answer. */
export function isMurageAuthored(json: unknown): boolean {
  return isMurageReport(json) || isMurageVoice(json);
}

/** isMurageReport as one SQL predicate over a `messages` row, never NULL. */
export function murageReportSql(alias: string): string {
  return `(json_type(${alias}.json,'$.murageLine') IS 'true' AND json_type(${alias}.json,'$.notTurnInput') IS 'true'`
    + ` AND json_extract(${alias}.json,'$.role') IS 'bot' AND json_extract(${alias}.json,'$.kind') IS 'text')`;
}

/** isMurageVoice as one SQL predicate over a `messages` row (alias `m`), for a reader that filters in the query (a bot's search). It hides
 * at least every row isMurageVoice hides: each of the four tests is read both as JavaScript types it (murage present and neither null nor
 * false, so 0 and "" count) and loosely (murageLine 1, the row's kind column as well as its stored kind), so it hides every row the
 * earlier forms hid. The search door still runs isMurageVoice on each row it keeps. Never NULL, so NOT of it is a verdict. The rule 23 and
 * 24 anchor checks do not use it: both judge with murageAnchor (murage-anchor.ts). */
export function murageVoiceSql(alias: string): string {
  const kinds = [...MURAGE_KINDS].map(kind => `'${kind}'`).join(",");
  return `((COALESCE(json_extract(${alias}.json,'$.murageLine'),0) = 1 AND NOT ${murageReportSql(alias)}) OR COALESCE(json_extract(${alias}.json,'$.actorKind'),'') = 'murage'`
    + ` OR COALESCE(json_extract(${alias}.json,'$.murage'),0) <> 0 OR COALESCE(json_type(${alias}.json,'$.murage'),'null') NOT IN ('null','false')`
    + ` OR ${alias}.kind IN (${kinds}) OR COALESCE(json_extract(${alias}.json,'$.kind'),'') IN (${kinds}))`;
}
