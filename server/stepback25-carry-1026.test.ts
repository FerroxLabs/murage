// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-SB25P-CARRY (H100 q1026-stepback25 port onto Train 3): the Forget list is rows of transcript_index_state (memory/forgotten-phrases.ts
// forgetRows), and the restore and its Undo (memcore/restore-forgets.ts carryCoreForgets, installation-restore.ts with from and to swapped)
// still carry a Forget's words into the folder that did not forget them, read back by the reader every Forget check uses (holdsForgottenPhrase)
// on a plain connection, as the restore opens the folders. A regression guard, not a base witness: GREEN on ad15d4b0f3 as well (its initializer made real tables).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { carryCoreForgets } from "./memcore/restore-forgets.ts";
import { SendStore, forgetHeld } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { MemoryIndex } from "./memcore/index.ts";
import { holdsForgottenPhrase, initializeForgetTables, noteForgottenPhrases } from "./memory/forgotten-phrases.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const X = "cobalt lanterns";
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "sb25-carry-")); dirs.push(dir);
  const messages = new DatabaseSync(join(dir, "messages.db")); try { initializeForgetTables(messages); } finally { messages.close(); }
  new MemoryIndex(join(dir, "memcore.db")).close();
  return dir;
}
/** A words Forget of X by `bot`, written as forget-one.ts writes the list (noteForgottenPhrases) on a plain connection. */
function forgetX(dir: string, bot: string): void { const db = new DatabaseSync(join(dir, "messages.db")); try { noteForgottenPhrases(db, bot, [X], 0); } finally { db.close(); } }
/** Whether `dir` refuses X for `bot`; a reader that cannot read the list answers its error (a Forget check that fails is no Forget). */
function holds(dir: string, bot: string): boolean | string {
  const db = new DatabaseSync(join(dir, "messages.db"));
  try { return holdsForgottenPhrase(db, bot, `a note about ${X}`); } catch (error) { return String(error); } finally { db.close(); }
}

it("W-SB25P-CARRY restore: the words the original forgot are carried into the restored older copy", () => {
  const original = folder(), restored = folder();
  forgetX(original, "bot-a");
  expect({ original: holds(original, "bot-a"), restored: holds(restored, "bot-a") }, "setup: only the original forgot X").toEqual({ original: true, restored: false });
  let carried: unknown; try { carried = carryCoreForgets(original, restored).phrases; } catch (error) { carried = String(error); }
  expect({ carried, restored: holds(restored, "bot-a"), other: holds(restored, "bot-b") }, "W-SB25P-CARRY restore").toEqual({ carried: 1, restored: true, other: false });
});

it("W-SB25P-CARRY undo: the words forgotten in the restored copy are carried back to the original by the Undo", () => {
  const original = folder(), restored = folder();
  forgetX(restored, "bot-a");
  expect({ original: holds(original, "bot-a"), restored: holds(restored, "bot-a") }, "setup: only the restored copy forgot X").toEqual({ original: false, restored: true });
  let carried: unknown; try { carried = carryCoreForgets(restored, original).phrases; } catch (error) { carried = String(error); }
  expect({ carried, original: holds(original, "bot-a"), other: holds(original, "bot-b") }, "W-SB25P-CARRY undo").toEqual({ carried: 1, original: true, other: false });
});

it("W-SB25P-CARRY waiting message", () => {
  const original = folder(), restored = folder();
  forgetX(original, "bot-a");
  const db = new DatabaseSync(join(restored, "messages.db"));
  try {
    const store = new SendStore(() => db);
    const text = `Visit\\n${X} and keep\\n${X}ide`;
    const { row } = store.accept({ kind: "bot", ownerId: "bot-a", threadId: "trip", sendId: "trip-plan", text, fingerprint: sendFingerprint(text) });
    store.queue(row.seq, undefined, text);
    expect(carryCoreForgets(original, restored).phrases).toBe(1);
    const kept = store.bySeq(row.seq)!;
    expect(kept.text).toBe(text);
    expect(forgetHeld(db, kept)).toBe(true);
  } finally { db.close(); }
});
