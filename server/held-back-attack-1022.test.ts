import { describe, expect, it } from "vitest";
import { useHeldBackFixture, JUDGE, outcome, CLEAN, claudeTurn, text, diag, replyTexts, acpOwnerTurn, TAKE_BACK_CLEAN, expectOwnerNeverHeld, expectToolRows, AFTER_REPEAT, VM, V2, expectNoLeak } from "./testing/held-back-attack-fixture.ts";

describe("JUDGE (no server): a held row is the held-back line or a projection that rebuilds this reply over value material only", () => {
  it.each(JUDGE)("%s", (_what, row, sent, forms, want) => {
    expect(outcome(row, sent, [sent], forms).split(":")[0]).toBe(want);
  });
});

describe("1.0.22 cause B attack set, real reply route: a reply that repeats what the turn masked is never read or stored, and a reply that repeats nothing is read word for word", () => {
  useHeldBackFixture();
  describe("CONTROL (GREEN on base and fix): the same clean replies, in a turn that masked nothing, are read and stored word for word", () => {
    it.each(CLEAN)("N$id $what", async ({ id, shown }) => {
      const turn = await claudeTurn(`n${id.slice(1)}`, shown.map(text));
      expect(turn.ended, diag(turn.read)).toBe(true);
      expect(replyTexts(turn.read), diag(turn.read)).toEqual(shown);
      expect(replyTexts(turn.stored), diag(turn.read)).toEqual(shown);
    }, 120_000);

    it("Nkn ACP: a harmless line taken back, then the answer: the answer is read and stored", async () => {
      const turn = await acpOwnerTurn("kn");
      expect(turn.ended, diag(turn.read)).toBe(true);
      // exactly one reply row, the answer word for word: no other row (a held, empty or replaced one) before or after it
      expect(replyTexts(turn.read), diag(turn.read)).toEqual([TAKE_BACK_CLEAN]);
      expect(replyTexts(turn.stored), diag(turn.read)).toEqual([TAKE_BACK_CLEAN]);
    }, 120_000);
  });

  describe("CLEAN (RED on base d91ec92098, GREEN on the fix): a tool result is masked, then a reply that repeats nothing is read and stored word for word", () => {
    it.each(CLEAN)("$id $what", async ({ id, steps, shown, hidden }) => {
      const turn = await claudeTurn(id, steps);
      expect(turn.ended, diag(turn.read)).toBe(true);
      expectToolRows(turn, steps);
      expectNoLeak(turn, hidden ?? [VM]);
      // base: each of these reads REPLY_WITHHELD, because the turn's latch held every later reply
      expect(replyTexts(turn.read), diag(turn.read)).toEqual(shown);
      expect(replyTexts(turn.stored), diag(turn.read)).toEqual(shown);
    }, 120_000);

    it("c15 DESIGN W2: the reply after one that repeated the value is read and stored; the repeat itself is not", async () => {
      const turn = await claudeTurn(AFTER_REPEAT.id, AFTER_REPEAT.steps);
      expect(turn.ended, diag(turn.read)).toBe(true);
      expectToolRows(turn, AFTER_REPEAT.steps);
      // q1023-ownermask (MAIN PREPARED OPTION B): neither reply is held back in the owner's own chat
      expectOwnerNeverHeld(turn, AFTER_REPEAT.steps, [VM]);
    }, 120_000);

    it("ckc ACP (the base R3 control of withheld-retract-api-1022): a credential line taken back, then a harmless answer: the answer is read and stored, the value is in no row", async () => {
      const turn = await acpOwnerTurn("kc");
      expect(turn.ended, diag(turn.read)).toBe(true);
      expectNoLeak(turn, [V2]);
      // exactly one reply row, the answer word for word: no other row (a held, empty or replaced one) before or after it
      expect(replyTexts(turn.read), diag(turn.read)).toEqual([TAKE_BACK_CLEAN]);
      expect(replyTexts(turn.stored), diag(turn.read)).toEqual([TAKE_BACK_CLEAN]);
    }, 120_000);
  });
});
