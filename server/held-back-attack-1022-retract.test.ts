import { describe, expect, it } from "vitest";
import { REPLY_WITHHELD } from "./owner-display.ts";
import { maskedInPlaceOf, registerRepeatedValueCases, useHeldBackFixture, outcome, diag, replyTexts, acpOwnerTurn, ATTACKS, TAKE_BACKS, leaks } from "./testing/held-back-attack-fixture.ts";

describe("1.0.22 cause B attack set, real reply route: a reply that repeats what the turn masked is never read or stored, and a reply that repeats nothing is read word for word", () => {
  useHeldBackFixture();
  registerRepeatedValueCases(ATTACKS.slice(36));

  describe("ATTACK, take-backs through the ACP driver (GREEN on base, must stay GREEN on the fix)", () => {
    it.each(TAKE_BACKS)("$id [CORE] $what", async ({ id, forms, parts }) => {
      const turn = await acpOwnerTurn(id);
      expect(turn.ended, diag(turn.read)).toBe(true);
      // the scripted message arrived and was judged: its row is the held-back line or a redacted projection, in the read and in the
      // store (a script that did not play, or an engine default reply, would read as ordinary text)
      // q1023-ownermask (MAIN PREPARED OPTION B): replaces the 1.0.21 owner-chat outcome (no value in the owner's read or store; the one
      // row held): the server log still holds no value, and the one reply row is never the held-back line: what the engine sent (a tail
      // of its parts, taken-back parts included) word for word or with a value under its own counted in-place mark
      // (MAIN-RULING 23:37:25Z W9: or masked in place token by token, maskedInPlaceOf)
      expect({ place: "the server log", leaked: leaks(turn.log, forms) }, diag(turn.read)).toEqual({ place: "the server log", leaked: [] });
      const sentParts = parts.filter((part): part is string => part !== null);
      const tails = sentParts.map((_part, from) => sentParts.slice(from).join(""));
      const judged = (row: string) => { if (row === REPLY_WITHHELD) return "held back"; if (tails.includes(row)) return "shown"; const result = outcome(row, sentParts.at(-1)!, tails, forms); return result === "held" || result === "shown" || tails.some(tail => maskedInPlaceOf(row, tail, forms)) ? "shown" : result; };
      for (const [place, rows] of [["the owner's read", replyTexts(turn.read)], ["the store", replyTexts(turn.stored)]] as const)
        expect({ place, outcomes: rows.map(judged) }, diag(turn.read)).toEqual({ place, outcomes: ["shown"] });
    }, 120_000);
  });

});
