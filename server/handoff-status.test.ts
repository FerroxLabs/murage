// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// F2 S4 (1.0.23): one status per hand-off. Real Store, real queueDelegation, real held exits, real receipts and ledger.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import {
  _resetPending, _simulateRestart, _loadPending, dismissHeldDelegation, findDelegationReceipt, holdBusyGaveUp, projectHandoffStatus,
  queueDelegation, recordDelegationReceipt, resendHeldDelegation, setHandoffStatusStore, settleHeldReceipt, walkHandoffStatus, confirmHandoffStopped, settleLateAcceptance,
} from "./delegations.ts";
import { _resetOwnerMigration } from "./pending-delegations-schema.ts";
import { ownerWorld, type OwnerWorld } from "./testing/handoff-worlds.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { released } from "./testing/released.ts";
import { status } from "./murage-status.ts";
import * as delegationsModule from "./delegations.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending(); _resetOwnerMigration(); });
afterEach(() => { setHandoffStatusStore(undefined); vi.restoreAllMocks(); _resetOwnerMigration(); _resetPending(); closeDatabase(); });

const chipOf = (w: OwnerWorld, id: string) => w.store.messageById(w.from.threadId, `ho-chip-${id}`) as { tool: { name: string; handoff?: { id: string; state: string } } } | undefined;
const ledger = (id: string) => database().prepare("SELECT state, final, chip_id FROM handoff_status WHERE id=?").get(id) as { state: string; final: number; chip_id: string } | undefined;
function queued(w: OwnerWorld, reason = "do it"): string {
  setHandoffStatusStore(w.store);
  const queuedResult = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "the work", reason, depth: 0, attempts: 0 } as never, 4, w.from.threadId);
  expect(queuedResult.result).toBe("ok");
  return queuedResult.id!;
}
const receipt = (w: OwnerWorld, id: string, extra: Record<string, unknown> = {}) =>
  recordDelegationReceipt({ id, sourceThreadId: w.from.threadId, toBotId: w.target.id, toBotName: "Helper", status: "failed", result: status("receipt_failed"), ...extra } as never);
const delegatedLines = (w: OwnerWorld) => w.store.messagesFor(w.from.threadId).filter(m => m.tool?.handoff !== undefined).length;
function held(_w: OwnerWorld, id: string): void { expect(holdBusyGaveUp(id, "busy")).toBe(true); }

describe("S4 hand-off status", () => {
  it("W9b: the chip and its ledger row exist from the queue commit, with the stable id, and it is the one 'Delegated to' line", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    expect(chipOf(w, id)?.tool).toMatchObject({ handoff: { id, state: "queued" } });
    expect(chipOf(w, id)?.tool.name).toContain("Delegated to @Helper");
    expect(ledger(id)).toMatchObject({ state: "queued:fresh", final: 0, chip_id: `ho-chip-${id}` });
    expect(delegatedLines(w)).toBe(1);
  });

  it("W10b: a held hand-off is HELD, never final, even though its held notice writes a receipt", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    held(w, id);
    receipt(w, id, { result: status("receipt_held_didnotstart", { name: "Helper" } as never) });
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("held");
    expect(chipOf(w, id)?.tool.name).toContain("Not sent yet: needs you");
    expect(ledger(id)?.final).toBe(0);
    _simulateRestart(); _loadPending(); walkHandoffStatus(w.store);
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("held");
  });

  it("W10c: Dismiss ends the chip in the same commit as the row's removal", () => {
    const w = ownerWorld("owner"); const id = queued(w); held(w, id);
    expect(dismissHeldDelegation(id, w.store)).toBe(true);
    expect(chipOf(w, id)?.tool.name).toBe("Ended: you dismissed it");
    expect(ledger(id)).toMatchObject({ final: 1, state: "ended:dismissed" });
  });

  it("W10e: Send again moves the SAME chip to the new hand-off; no second chip and no second line", () => {
    const w = ownerWorld("owner"); const id = queued(w); held(w, id);
    const again = resendHeldDelegation(w.bus, id);
    expect(again.result).toBe("ok");
    const newId = again.id!;
    expect(newId).not.toBe(id);
    expect(chipOf(w, id)?.tool.handoff).toMatchObject({ id: newId, state: "queued" });
    expect(chipOf(w, newId)).toBeUndefined();
    expect(ledger(id)).toBeUndefined();
    expect(ledger(newId)).toMatchObject({ chip_id: `ho-chip-${id}`, final: 0 });
    expect(delegatedLines(w)).toBe(1);
  });

  it("W10: FINAL is sticky: a stale non-final call after the final receipt leaves the chip alone", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    recordDelegationReceipt({ id, sourceThreadId: w.from.threadId, toBotId: w.target.id, toBotName: "Helper", status: "done", result: released("all done") } as never);
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("done");
    projectHandoffStatus(id, w.store);
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("done");
    expect(ledger(id)?.final).toBe(1);
  });

  it("W12: evidence reads Partly done, no evidence reads Ended; a stop the owner confirmed reads Stopped", () => {
    const w = ownerWorld("owner");
    const a = queued(w, "a"), b = queued(w, "b"), c = queued(w, "c");
    receipt(w, a, { evidence: true });
    receipt(w, b);
    receipt(w, c, { status: "cancelled", stoppedByOwner: true, result: status("receipt_owner_stopped") });
    expect(chipOf(w, a)?.tool.handoff?.state).toBe("partly_done");
    expect(chipOf(w, b)?.tool.handoff?.state).toBe("ended");
    expect(chipOf(w, b)?.tool.name).toBe("Ended: it did not finish");
    expect(chipOf(w, c)?.tool.handoff?.state).toBe("stopped");
    expect(findDelegationReceipt(a)?.evidence).toBe(true);
  });

  it("W13: a crash between the receipt and the chip is repaired by the boot walk; a row gone with no receipt ends 'it did not finish'", () => {
    const w = ownerWorld("owner"); const id = queued(w), lost = queued(w, "lost");
    setHandoffStatusStore(undefined);
    database().prepare("DELETE FROM pending_delegations WHERE id=?").run(id);
    recordDelegationReceipt({ id, sourceThreadId: w.from.threadId, toBotId: w.target.id, toBotName: "Helper", status: "done", result: released("ok") } as never);
    expect(ledger(id)?.final).toBe(0);
    database().prepare("DELETE FROM pending_delegations WHERE id=?").run(lost);
    walkHandoffStatus(w.store);
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("done");
    expect(chipOf(w, lost)?.tool.name).toBe("Ended: it did not finish");
  });

  it("W18: a reply held for the owner's check is CHECKING (not final); releasing it finishes the chip from the settled receipt", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    recordDelegationReceipt({ id, sourceThreadId: w.from.threadId, toBotId: w.target.id, toBotName: "Helper", status: "done", result: released("held words"), held: { messageId: "m-held", since: 1 } } as never);
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("checking");
    receipt(w, id, { status: "failed" });
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("checking");
    settleHeldReceipt(id, { held: null });
    expect(chipOf(w, id)?.tool.handoff?.state).toBe("done");
  });

  it("W16: busy then Stop on a new hand-off writes no 'stopped by you' row; the chip says Stopped", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    receipt(w, id, { status: "cancelled", stoppedByOwner: true, result: status("receipt_owner_stopped") });
    expect(w.store.messagesFor(w.from.threadId).some(m => m.tool?.name?.includes("stopped by you"))).toBe(false);
    expect(chipOf(w, id)?.tool.name).toBe("Stopped");
  });
  it("H27 W14-PACK: the pack the guard named stays on the chip through the final write and a later confirmed Stop", () => {
    const w = ownerWorld("owner"); const id = queued(w);
    // the pack guard's seam (server/index.ts delegationPackGuard -> delegations.ts noteHandoffPackLent); absent on a build without H27
    const mark = (delegationsModule as { noteHandoffPackLent?: (id: string, packId: string) => void }).noteHandoffPackLent ?? (() => {});
    mark(id, "pack-x");
    receipt(w, id, { result: status("delegated_turn_stopped") });
    const pack = () => (chipOf(w, id)?.tool.handoff as { pack?: string } | undefined)?.pack ?? null;
    expect({ state: chipOf(w, id)?.tool.handoff?.state, pack: pack() }).toEqual({ state: "ended", pack: "pack-x" });
    expect(confirmHandoffStopped(id)).toBe(true);
    expect({ state: chipOf(w, id)?.tool.handoff?.state, pack: pack() }).toEqual({ state: "stopped", pack: "pack-x" });
  });

  it("W14 late order (Fable M1 / Opus M3): a Stop confirmed after the stopped turn ended the chip upgrades it to Stopped once; a refusal chip never moves", () => {
    const w = ownerWorld("owner"); const id = queued(w), refused = queued(w, "refused");
    // the stopped turn.completed landed first: no owner flag yet, the chip reads the delegated-turn stop
    receipt(w, id, { result: status("delegated_turn_stopped") });
    expect(chipOf(w, id)?.tool.name).toBe("Ended: stopped before it finished");
    expect(ledger(id)).toMatchObject({ final: 1, state: "ended:delegated_turn_stopped" });
    // the close receipt confirms the owner's Stop afterwards (noteOwnerStopConfirmed in index.ts)
    expect(confirmHandoffStopped(id)).toBe(true);
    expect(chipOf(w, id)?.tool.name).toBe("Stopped");
    expect(ledger(id)).toMatchObject({ final: 1, state: "stopped" });
    expect(findDelegationReceipt(id)?.stoppedByOwner).toBe(true);
    expect(confirmHandoffStopped(id)).toBe(false);
    // the flag is durable: with no chip store at confirmation (FINAL left open), a restart's boot walk still reads Stopped from the receipt
    const late = queued(w, "late");
    setHandoffStatusStore(undefined);
    receipt(w, late, { result: status("delegated_turn_stopped") });
    expect(ledger(late)?.final).toBe(0);
    expect(confirmHandoffStopped(late, undefined)).toBe(false);
    _simulateRestart(); _loadPending();
    expect(findDelegationReceipt(late)?.stoppedByOwner).toBe(true);
    // the settled row is gone at boot (a receipt exists only after its started row was removed); the walk then reads the durable flag
    database().prepare("DELETE FROM pending_delegations WHERE id=?").run(late);
    walkHandoffStatus(w.store);
    expect(chipOf(w, late)?.tool.name).toBe("Stopped");
    setHandoffStatusStore(w.store);
    // JOINT RULING: a Stop still HELD when the refusal froze keeps the refusal ending, even if it confirms later
    receipt(w, refused, { result: status("delegated_turn_failed", { why: "submission_refused" } as never) });
    const refusedName = chipOf(w, refused)?.tool.name;
    expect(refusedName).toMatch(/^Ended: /);
    expect(confirmHandoffStopped(refused)).toBe(false);
    expect(findDelegationReceipt(refused)?.stoppedByOwner).toBeUndefined();
    expect(chipOf(w, refused)?.tool.name).toBe(refusedName);
  });

  it("W10f / Fable M3: a held hand-off that already ran reads Partly done when it left stored work (evidence_at), Ended otherwise", () => {
    const w = ownerWorld("owner"); const ran = queued(w, "ran"), partly = queued(w, "partly");
    held(w, ran); held(w, partly);
    database().prepare("UPDATE pending_delegations SET evidence_at=? WHERE id=?").run(Date.now(), partly);
    settleLateAcceptance(w.bus, ran);
    settleLateAcceptance(w.bus, partly);
    expect(chipOf(w, ran)?.tool.name).toBe("Ended: Murage restarted while it ran");
    expect(chipOf(w, partly)?.tool.name).toBe("Partly done");
    expect(ledger(partly)).toMatchObject({ final: 1, state: "partly_done" });
  });
  it("W6 (F2 S2): destination new without the owner's proof is refused and nothing is queued, even with a caller-supplied freshKey/freshRooted", () => {
    const w = ownerWorld("owner"); setHandoffStatusStore(w.store);
    const before = w.store.messagesFor(w.from.threadId).length;
    const refused = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "fresh work", depth: 0, attempts: 0, destination: "new", freshKey: "forged", freshRooted: true } as never, 4, w.from.threadId);
    expect(refused.result).toBe("fresh_needs_owner");
    expect(database().prepare("SELECT COUNT(*) AS n FROM pending_delegations").get()).toMatchObject({ n: 0 });
    expect(w.store.messagesFor(w.from.threadId).length).toBe(before);
  });
});
