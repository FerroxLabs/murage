// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import type { Message, Store } from "./store.ts";

/** F2 S4 (1.0.23): one status per hand-off, always true. The "Delegated to @X" chip in the source chat is the one surface;
 * `handoff_status` is its durable index (ids, state words and status keys only, never source text). The state is a projection:
 * it is never an input to dispatch, authority or D6a. Producer = delegations.ts (the seams in DESIGN section 5); consumer = the chat renderer. */
export type StatusKind = "queued" | "held" | "working" | "checking" | "done" | "partly_done" | "ended" | "no_answer" | "stopped";
export interface Chip {
  kind: StatusKind;
  /** queued: fresh | busy | didnt-start | capacity | parked; ended: the reason key. */
  detail?: string;
  /** queued retries: "2" of 3. */
  attempt?: number;
  /** working: the chat it runs in. */
  link?: string;
}
/** The chip writer: a store that can patch the chip; `messageById` (to keep the chip's other tool fields) is optional for minimal hosts. */
export type StatusStore = Pick<Store, "patchMessage"> & Partial<Pick<Store, "messageById">>;
export const FINAL_KINDS: ReadonlySet<StatusKind> = new Set(["done", "partly_done", "ended", "no_answer", "stopped"]);
/** "ran_partly": a held hand-off that already ran and left stored partial work (`evidence_at`) reads Partly done, as W12 does (Fable M3). */
export type HeldEnding = "dismissed" | "expired" | "ran" | "ran_partly" | "unreadable" | "request_ended" | { resent: string };

/** Owner words for an ended hand-off, by receipt key or held exit (MURAGE-UX-BAR plain words; never the bot-facing receipt line). */
const ENDED_REASON: Record<string, string> = {
  receipt_turn_unfinished: "your chat's turn stopped before it was sent",
  receipt_request_gone: "the request it belonged to was removed",
  receipt_restart: "Murage restarted while it ran",
  ran: "Murage restarted while it ran",
  receipt_failed: "it did not finish",
  receipt_deleted: "a chat was deleted",
  receipt_stayed_busy: "it stayed busy",
  receipt_held_busy: "it stayed busy",
  receipt_held_didnotstart: "it didn't start",
  dismissed: "you dismissed it",
  expired: "it waited 30 days and was not sent",
  unreadable: "it could not be sent again",
  host_stop: "stopped before it finished",
  delegated_turn_stopped: "stopped before it finished",
  delegated_turn_failed: "it did not finish",
};
const QUEUED_REASON: Record<string, string> = {
  fresh: "after this turn", capacity: "waiting for room", parked: "finding the bot",
};

/** The chip's words. `name` is the delegate's name. */
export function chipText(name: string, chip: Chip, reason?: string): string {
  const at = `@${name}`;
  const tail = reason ? `: ${reason}` : "";
  switch (chip.kind) {
    case "queued": {
      const detail = chip.detail ?? "fresh";
      if (detail === "busy") return `Queued for ${at}: ${name} is busy (try ${chip.attempt ?? 1} of 3)`;
      if (detail === "didnt-start") return `Queued for ${at}: it didn't start, trying again (${chip.attempt ?? 1} of 3)`;
      if (detail === "parked") return `Queued for ${at}: finding ${at}`;
      return `Queued for ${at}: ${QUEUED_REASON[detail] ?? "after this turn"}`;
    }
    case "held": return `Not sent yet: needs you (${at})${tail}`;
    case "working": return `${name} is working on it${chip.link ? " in a linked chat" : ""}`;
    case "checking": return "Finished: checking the answer";
    case "done": return "Done";
    case "partly_done": return "Partly done";
    case "no_answer": return "No answer";
    case "stopped": return "Stopped";
    case "ended": return `Ended: ${ENDED_REASON[chip.detail ?? ""] ?? chip.detail ?? "it did not finish"}`;
  }
}

/** `pack` (H27): the hand-off's delegation pack once a write carried its lent lines, so the owner's chip can open them (DelegationPack.tsx). */
export interface HandoffTool { id: string; state: StatusKind; to: string; detail?: string; pack?: string }
export interface LedgerRow { id: string; source_thread_id: string; chip_id: string; state: string; final: number; updated_at: number }

export function initializeHandoffStatus(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS handoff_status (
    id TEXT PRIMARY KEY,
    source_thread_id TEXT NOT NULL,
    chip_id TEXT NOT NULL,
    state TEXT NOT NULL,
    final INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS handoff_status_open ON handoff_status(final, id);`);
}

export const chipIdOf = (id: string): string => `ho-chip-${id}`;
const stateWord = (chip: Chip): string => chip.kind + (chip.detail ? `:${chip.detail}` : "");

export function ledgerRow(db: DatabaseSync, id: string): LedgerRow | undefined {
  return db.prepare("SELECT id, source_thread_id, chip_id, state, final, updated_at FROM handoff_status WHERE id=?").get(id) as unknown as LedgerRow | undefined;
}

export function insertLedger(db: DatabaseSync, row: { id: string; sourceThreadId: string; chipId: string; chip: Chip }): void {
  db.prepare("INSERT INTO handoff_status(id, source_thread_id, chip_id, state, final, updated_at) VALUES(?,?,?,?,0,?)")
    .run(row.id, row.sourceThreadId, row.chipId, stateWord(row.chip), Date.now());
}

/** Write `chip` to the ledger and the chip row in ONE transaction (Store.patchMessage `within`). FINAL is sticky: a final ledger row is never
 * touched again. Without a store the chip cannot be patched, so a FINAL stays `final=0` for the boot walk to settle and a non-final state is
 * written to the ledger alone. Returns whether the ledger row changed. Never throws into its caller. */
export function writeStatus(db: DatabaseSync, store: StatusStore | undefined, id: string, chip: Chip, reason?: string): boolean {
  try {
    const row = ledgerRow(db, id);
    if (!row || row.final === 1) return false;
    const final = FINAL_KINDS.has(chip.kind);
    let changed = false;
    const commit = () => {
      changed = Number(db.prepare("UPDATE handoff_status SET state=?, final=?, updated_at=? WHERE id=? AND final=0").run(stateWord(chip), final ? 1 : 0, Date.now(), id).changes) === 1;
    };
    if (!store) { if (!final) commit(); return changed; }
    const current = store.messageById?.(row.source_thread_id, row.chip_id) as (Message & { tool?: { name: string; handoff?: HandoffTool } }) | undefined;
    const handoff = current?.tool?.handoff;
    const name = handoff?.to ?? "the bot";
    const pack = handoff?.pack;
    const next: HandoffTool = { id, state: chip.kind, to: name, ...(chip.detail ? { detail: chip.detail } : {}), ...(pack ? { pack } : {}) };
    store.patchMessage(row.source_thread_id, row.chip_id, { tool: { ...(current?.tool ?? { name: "" }), name: chipText(name, chip, reason), handoff: next } } as Partial<Message>, commit);
    return changed;
  } catch { return false; }
}

/** H27: the pack guard passed a write that carried this hand-off's lent lines (delegation_packs.prepared): the chip names the pack, once, final or not,
 * and every later status write keeps it. The owner route reads the lines live on each opening. Never throws into the write. */
export function markPackLent(db: DatabaseSync, store: StatusStore | undefined, id: string, packId: string): void {
  try {
    const row = ledgerRow(db, id);
    const current = row && store?.messageById?.(row.source_thread_id, row.chip_id) as (Message & { tool?: { name: string; handoff?: HandoffTool } }) | undefined;
    const handoff = current?.tool?.handoff;
    if (!row || !store || !current?.tool || !handoff || handoff.id !== id || handoff.pack === packId) return;
    store.patchMessage(row.source_thread_id, row.chip_id, { tool: { ...current.tool, handoff: { ...handoff, pack: packId } } } as Partial<Message>);
  } catch { /* the chip keeps its words; the pack is still readable by id */ }
}

/** JOINT RULING STOP-VS-REFUSAL, the late arrival order (Fable M1 / Opus M3): the owner's Stop is confirmed only after its close receipt, which can land after
 * the stopped turn.completed already ended the chip "stopped before it finished". That one FINAL, and only it, may become STOPPED once, when the confirmation
 * arrives. A refusal's chip is never touched (its own state word), so a Stop still held at the refusal's freeze keeps Ended(refusal). */
export function upgradeToStopped(db: DatabaseSync, store: StatusStore | undefined, id: string): boolean {
  try {
    const row = ledgerRow(db, id);
    if (!row || row.final !== 1 || row.state !== "ended:delegated_turn_stopped" || !store) return false;
    let changed = false;
    const current = store.messageById?.(row.source_thread_id, row.chip_id) as (Message & { tool?: { name: string; handoff?: HandoffTool } }) | undefined;
    const name = current?.tool?.handoff?.to ?? "the bot", pack = current?.tool?.handoff?.pack;
    store.patchMessage(row.source_thread_id, row.chip_id, { tool: { ...(current?.tool ?? { name: "" }), name: chipText(name, { kind: "stopped" }), handoff: { id, state: "stopped", to: name, ...(pack ? { pack } : {}) } } } as Partial<Message>, () => {
      changed = Number(db.prepare("UPDATE handoff_status SET state='stopped', updated_at=? WHERE id=? AND final=1 AND state='ended:delegated_turn_stopped'").run(Date.now(), id).changes) === 1;
    });
    return changed;
  } catch { return false; }
}

/** Maps the settled receipt to its FINAL chip (DESIGN section 3, "Mapping to FINAL"). Called only when the row is gone or not held. */
export function finalStatusOf(receipt: {
  status: string; held?: unknown; evidence?: true; stoppedByOwner?: true; resultStatus?: { key: string }; result?: string;
}, noAnswerLine: readonly string[]): Chip {
  if (receipt.held !== undefined) return { kind: "checking" };
  if (receipt.status === "done") {
    return receipt.resultStatus && noAnswerLine.includes(receipt.resultStatus.key) ? { kind: "no_answer" } : { kind: "done" };
  }
  if (receipt.stoppedByOwner === true) return { kind: "stopped" };
  if (receipt.evidence === true) return { kind: "partly_done" };
  return { kind: "ended", detail: receipt.resultStatus?.key ?? "receipt_failed" };
}

/** Boot walk: the open ledger rows, a page at a time by id. */
export function openLedgerPage(db: DatabaseSync, after: string, limit = 200): LedgerRow[] {
  return db.prepare("SELECT id, source_thread_id, chip_id, state, final, updated_at FROM handoff_status WHERE final=0 AND id>? ORDER BY id LIMIT ?").all(after, limit) as unknown as LedgerRow[];
}
