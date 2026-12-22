// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-roomstart. Owners: this witness, consuming-turn-response.ts releaseAfterPendingCheck (and the writer's unsealed rethrow of a pending
// deferral) and its call in handoff-boundary.ts askBotRoute = q1026-roomstart; the fence, deny reader, ledger and revoke walk are unchanged
// (their owners); rulings = MAIN.
// After a restart that shares a bot, the start's revoke walk holds context checking:pending for seconds: the asking turn's held context, or
// (the R3c A2 shape, ev/dbg36b) the answer's own provenance, the teammate's reply whose thread the walk re-walks. The answer used to be written
// at once and refused on that pending check (send-fence.ts retainedRefusal), so the room never saw it. Its first write now meets the check
// deferred (nothing written, nothing sealed), waits for that exact check and writes once more under the full fence: still checking is not a
// refusal, a proven revoke still is, and the first try wrote nothing. The booted-server row is shared-bots-socket.test.ts R3c A2.
// Real writer, real retained fence, real deny reader, real exact wait and the real revoke runner it wakes; nothing is mocked.
import { afterEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { consumingFixture, fixtureHttp } from "./testing/consuming-fixture.ts";
import { enqueueNode } from "./memory/revoke-marker.ts";
import { refsLookup } from "./memory/deny-read.ts";
import { MEMBER } from "./memory/testing/writetime-fixture.ts";
import type { LineageVerdict } from "./memory/lineage-types.ts";
import * as response from "./consuming-turn-response.ts";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const held = { kind: "line", threadId: "T", messageId: "X" } as const;
const ANSWER = "peer says: fixture answer words";
const reply = { kind: "line", threadId: "P", messageId: "Q" } as const;
// the base build has no wait: the answer is written once, at once
const releaseAfterPendingCheck = (response as { releaseAfterPendingCheck?: (writer: object, write: () => void, maxMs?: number) => Promise<void> })
  .releaseAfterPendingCheck ?? (async (_writer: object, write: () => void) => write());
const named = (verdicts: LineageVerdict[]) => verdicts.map(verdict => `${verdict.state}:${"reason" in verdict ? verdict.reason : ""}`);

/** A room member's turn (no owner hook) that asked a teammate; its held line X (thread T, lsn 1) is in the turn's context. */
function asking(ownerTurn = false) {
  const refused: LineageVerdict[] = [];
  const f = consumingFixture(undefined, { botId: randomUUID(), ownerTurn, onRefused: verdict => { refused.push(verdict); } }); cleanups.push(() => f.close());
  const sink = fixtureHttp(f.binding, "POST /api/internal/ask-bot");
  const attemptsOut: number[] = [];
  const written = () => sink.output.filter(part => part.body !== undefined).map(part => part.body).join("");
  /** A revoke left owed at the start opens a pending window over thread T: the held line reads checking:pending until its walk ends. */
  const owed = (node: () => void) => {
    f.f.job(1, 50).pending("T", 1); node();
    expect(refsLookup(f.f.db, [held], MEMBER)).toMatchObject({ state: "checking", reason: "pending" });
  };
  return { f, sink, refused, written, attemptsOut,
    /** the walk's owed node is elsewhere (thread U): once walked, X is still shown */
    owedElsewhere: () => owed(() => enqueueNode(f.f.db, 1, { kind: "line", threadId: "U", lsn: 1 })),
    /** the walk's owed node is X itself: once walked, X is revoked */
    owedOnHeldLine: () => owed(() => enqueueNode(f.f.db, 1, { kind: "line", threadId: "T", lsn: 1 })),
    /** a node no walk can read: the check stays pending (direct-rebuild-hold-api.test.ts leaves the same) */
    owedForever: () => owed(() => f.f.db.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(1,1,'{unreadable')").run()),
    /** a teammate's reply Q (thread P, lsn 3), the answer's own provenance, whose thread the walk re-walks: Q reads checking:pending while
     * the asking turn's held line X stays shown (ev/dbg36b); `revoked`: the walk's owed node is Q itself */
    answerRefPending: (revoked = false) => {
      f.f.reply("P", "Q", 3);
      f.f.job(1, 50).pending("P", 3); enqueueNode(f.f.db, 1, { kind: "line", threadId: revoked ? "P" : "U", lsn: revoked ? 3 : 1 });
      expect({ held: refsLookup(f.f.db, [held], MEMBER), answer: refsLookup(f.f.db, [reply], MEMBER) })
        .toMatchObject({ held: { state: "shown" }, answer: { state: "checking", reason: "pending" } });
    },
    /** askBotRoute's end: the answer goes through the turn's writer (the bot egress writer stages its refs, then writes the body); its full
     * fence decides. `attemptsOut` = the bytes already out when each try began (the retry must find none). */
    answer: async (maxMs?: number, refs: Array<typeof held | typeof reply> = []) => {
      await releaseAfterPendingCheck(sink.writer, () => {
        attemptsOut.push(sink.output.length);
        response.stageConsumingResponse(sink.writer, refs); sink.writer.writeHead(200, { "content-type": "application/json" }); sink.writer.end(JSON.stringify({ text: ANSWER }));
      }, maxMs).catch(error => { if ((error as { code?: string }).code !== "MEMORY_CONTEXT_REVOKED") throw error; });
    },
  };
}
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("ROOMSTART-W2 an answer that meets a pending check waits for the walk and is written once the check says shown; the turn is not refused", async () => {
  const a = asking();
  a.owedElsewhere();
  await a.answer(10_000);
  expect({ refused: named(a.refused), status: a.sink.output[0]?.status, written: a.written() }, "still checking is not a refusal")
    .toEqual({ refused: [], status: 200, written: JSON.stringify({ text: ANSWER }) });
  expect(refsLookup(a.f.f.db, [held], MEMBER), "the walk really ended (no check skipped)").toEqual({ state: "shown" });
});

it("ROOMSTART-W3 a check that ends in a proven revoke refuses the answer for that revoke: nothing of it is written", async () => {
  const a = asking();
  a.owedOnHeldLine();
  await a.answer(10_000);
  expect(a.written(), "revoked context never reaches the room").not.toContain("fixture answer");
  expect(named(a.refused), "refused once, by the revoke the check proved").toEqual(["withheld:deny-line"]);
});

it("ROOMSTART-W4 a check still pending at the bound refuses as before, after the bound, and writes nothing of the answer", async () => {
  const a = asking();
  a.owedForever();
  const started = performance.now();
  await a.answer(300);
  const waited = performance.now() - started;
  expect(a.written(), "an unchecked answer is never written").not.toContain("fixture answer");
  expect(named(a.refused)).toEqual(["checking:pending"]);
  expect(waited, "the refusal comes at the bound, not at once").toBeGreaterThanOrEqual(280);
});

it("ROOMSTART-W5 a turn replaced while its answer waits (Stop, restart) writes nothing, and the wait alone refused nothing", async () => {
  const a = asking();
  a.owedForever();
  const done = a.answer(10_000);
  await settle(150);
  expect(named(a.refused), "still checking is not a refusal").toEqual([]);
  a.f.replace();
  const started = performance.now();
  await done;
  expect(performance.now() - started, "the wait ends with the turn, not at its bound").toBeLessThan(5_000);
  expect(a.written(), "a replaced turn's answer is never written").not.toContain("fixture answer");
});

// MAIN-RULING q1026-roomstart A2 (2026-12-16T06:39Z): "another bot's late answer into an owner turn may use the bounded wait; the owner's
// message, Stop and chat still wait 0." W6 used to assert the owner's turn judged the answer at once (0 wait); it flips to the ruling.
it("ROOMSTART-W6 another bot's late answer into an OWNER turn (R3c A2) waits for the check and is written once; the turn is not refused", async () => {
  const a = asking(true);
  a.answerRefPending();
  await a.answer(10_000, [reply]);
  expect({ refused: named(a.refused), status: a.sink.output[0]?.status, written: a.written(), outAtEachTry: a.attemptsOut },
    "the owner's room gets the teammate's answer, once").toEqual({ refused: [], status: 200, written: JSON.stringify({ text: ANSWER }), outAtEachTry: [0, 0] });
});

it("ROOMSTART-W6S the owner's Stop ends that wait at the next Stop look: nothing written, and the wait alone refused nothing", async () => {
  const a = asking(true);
  a.owedForever();
  const done = a.answer(10_000);
  await settle(150);
  expect({ refused: named(a.refused), out: a.sink.output.length }, "while it waits the owner's turn is still working: not refused, not sealed, nothing out")
    .toEqual({ refused: [], out: 0 });
  a.f.replace();
  const stopped = performance.now();
  await done;
  expect(performance.now() - stopped, "the Stop ends the wait within one Stop look (1 s), not at the bound").toBeLessThan(1_500);
  expect(a.written(), "a stopped turn's answer is never written").not.toContain("fixture answer");
});

it("ROOMSTART-W6B an OWNER turn's answer still unchecked at the bound refuses as before and is never written past the check", async () => {
  const a = asking(true);
  a.owedForever();
  const started = performance.now();
  await a.answer(300);
  expect(performance.now() - started, "the bound, not more").toBeLessThan(2_000);
  expect(a.written(), "an unchecked answer is never written").not.toContain("fixture answer");
  expect(named(a.refused)).toEqual(["checking:pending"]);
});

it("ROOMSTART-W6R an OWNER turn's answer whose provenance the walk proves revoked (Forget) is refused for that revoke: no bytes of it", async () => {
  const a = asking(true);
  a.answerRefPending(true);
  await a.answer(10_000, [reply]);
  expect(a.written(), "forgotten words never reach the owner's room").not.toContain("fixture answer");
  expect(named(a.refused)).toEqual(["withheld:deny-line"]);
});

it("ROOMSTART-W7 an answer whose own provenance is still checked by the walk (the R3c A2 shape) waits and is written once; the first try wrote nothing", async () => {
  const a = asking();
  a.answerRefPending();
  await a.answer(10_000, [reply]);
  expect({ refused: named(a.refused), status: a.sink.output[0]?.status, written: a.written(), outAtEachTry: a.attemptsOut },
    "still checking is not a refusal; one answer, and the retry found no bytes from the first try")
    .toEqual({ refused: [], status: 200, written: JSON.stringify({ text: ANSWER }), outAtEachTry: [0, 0] });
  expect(a.sink.output.filter(part => part.body !== undefined), "never two answers").toHaveLength(1);
  expect(refsLookup(a.f.f.db, [reply], MEMBER), "the walk really ended (no check skipped)").toEqual({ state: "shown" });
});

it("ROOMSTART-W7R an answer whose own provenance the walk proves revoked is refused for that revoke: no bytes of it", async () => {
  const a = asking();
  a.answerRefPending(true);
  await a.answer(10_000, [reply]);
  expect(a.written(), "revoked words never reach the room").not.toContain("fixture answer");
  expect(named(a.refused), "refused once, by the revoke the check proved").toEqual(["withheld:deny-line"]);
});
