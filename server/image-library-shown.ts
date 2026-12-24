// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A saved prompt block a bot wrote in a turn rests on that turn (recordTurnObject). When the owner
// forgets what the turn rested on, the block is withheld like any other memory object: the list and
// the get hand a bot only the blocks the write-time lookup still shows.
import type { DatabaseSync } from "node:sqlite";
import { doorReader } from "./bot-read.ts";
import { memoryRefKey } from "./memory/lineage-types.ts";
import { memoryLookup, refsLookup } from "./memory/deny-read.ts";
import type { LineageRef, TurnLineage } from "./memory/lineage-types.ts";
import { fileRef } from "./memory/prompt-parts.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";

/** An image-library item a bot keeps (a prompt block, a reference pack) as a lineage object: every version of a name is one object. */
export const imageLibraryRef = (libraryKey: string, kind: "prompt-block" | "reference-pack", name: string) => fileRef(libraryKey, `image-${kind}:${name}`);

/** M21 (SEAN-RULED :21626 (2), as 1.0.25): forgetting a bot's reply also hides a prompt block version that the same turn saved. The block
 * rests on the turn's prefix, not on its reply, and S1 follows no derived content, so the only key is the save's: one row per block version
 * (image_prompt_block_saves), written with the save inside a turn (index.ts, the save route). A side table, not a column: 1.0.25 inserts
 * blocks positionally (image-library.ts savePromptBlock). A version saved outside a turn, before 1.0.26 or while rolled back has no row. */
export function recordPromptBlockSave(db: DatabaseSync, blockId: string, turn: TurnLineage | undefined): void {
  if (turn) db.prepare("INSERT OR IGNORE INTO image_prompt_block_saves(block_id,thread_id,turn_lsn) VALUES(?,?,?)").run(blockId, turn.threadId, turn.turnLsn);
}
/** The most lines after a turn's start read for its own lines (PK range of the thread, filtered on turn_lsn): a turn's lines are written
 * while it runs, so they sit right after its start; another member's turn in a room can interleave, never 1024 lines. */
const TURN_LINES_READ = 1024;
/** The saving turn's own lines, as line refs; none for a version with no save row. */
function savingTurnLines(db: DatabaseSync, blockId: string): LineageRef[] {
  const save = db.prepare("SELECT thread_id AS t,turn_lsn AS l FROM image_prompt_block_saves WHERE block_id=?").get(blockId) as { t: string; l: number } | undefined;
  if (!save) return [];
  return (db.prepare("SELECT message_id AS id,turn_lsn AS turn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND lsn>? ORDER BY lsn LIMIT ?")
    .all(save.t, save.l, TURN_LINES_READ) as { id: string; turn: number | null }[])
    .filter(line => line.turn === save.l).map(line => ({ kind: "line", threadId: save.t, messageId: line.id }) as LineageRef);
}

/** The blocks the lookup still shows. A workspace block rests on the owner, not on a turn, so it stays; a bot block whose lookup is
 * withheld, still checking or failed is left out (fail closed). */
export function shownPromptBlocks<T extends { id: string; name: string; scope: string }>(db: DatabaseSync, libraryKey: string, blocks: readonly T[]): T[] {
  const own = blocks.filter(block => block.scope === "bot");
  if (!own.length) return [...blocks];
  let verdicts: ReturnType<typeof memoryLookup>;
  const hiddenSaves = new Set<string>();
  try {
    verdicts = memoryLookup(db, own.map(block => imageLibraryRef(libraryKey, "prompt-block", block.name)), doorReader());
    // M21: a version whose saving turn has a line the door no longer shows (its reply forgotten, the chat deleted) goes with that line
    for (const block of own) { const lines = savingTurnLines(db, block.id); if (lines.length && refsLookup(db, lines, doorReader()).state !== "shown") hiddenSaves.add(block.id); }
  }
  catch { return blocks.filter(block => block.scope !== "bot"); }
  return blocks.filter(block => block.scope !== "bot" || (!hiddenSaves.has(block.id) && verdicts.get(memoryRefKey(imageLibraryRef(libraryKey, "prompt-block", block.name)))?.state === "shown"));
}

/** q1026-stepback25 (MAIN round 8): before a step back drops image_prompt_block_saves, every pending reply Forget is applied to the versions it
 * links. A bot version whose saving turn the door does not show (the check above; a failed check counts as not shown) is soft-deleted, as a
 * delete does, so the build stepped back to, which has no save key, never hands it back, and neither does this build after the return. */
export function hideForgottenPromptBlockSaves(db: DatabaseSync, now = Date.now()): number {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='image_prompt_block_saves'").get()) return 0;
  const live = db.prepare("SELECT s.block_id AS id FROM image_prompt_block_saves s JOIN image_prompt_blocks b ON b.id=s.block_id WHERE b.scope='bot' AND b.deleted_at IS NULL").all() as { id: string }[];
  const hidden = live.map(row => row.id).filter(id => {
    try { const lines = savingTurnLines(db, id); return lines.length > 0 && refsLookup(db, lines, doorReader()).state !== "shown"; } catch { return true; }
  });
  const hide = db.prepare("UPDATE image_prompt_blocks SET deleted_at=? WHERE id=? AND deleted_at IS NULL");
  beginWrite(db, "hide_forgotten_block_saves");
  try { for (const id of hidden) hide.run(now, id); endWrite(db, "hide_forgotten_block_saves"); }
  catch (error) { try { undoWrite(db, "hide_forgotten_block_saves"); } catch { /* the first failure wins */ } throw error; }
  return hidden.length;
}
