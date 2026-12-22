// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-pwmask (ASTRA :16192, MAIN-RULING :16195 (2)). Owners: lane q1025-pwmask owns this witness and the spoken-password rule in
// shared/redact.ts (SPOKEN_PASSWORD); rulings = MAIN.
//
// A spoken value of 100k characters (a punctuation run, then a letter) is read in one linear pass by each production entry point
// that runs the spoken-password rule (`passcode x`): the owner's chat (redactOwnerZone, server/owner-display.ts:144), the owner's stored-history read
// (redactOwnerHistory, server/transcript-page.ts) and the turn scan (scanTurnText, server/redact-turn.ts:73). An unanchored trailing
// punctuation trim (`[.,;:!?)\]]+$`) retries from every start of the run: about 8 s per call at 100k on a build box (2 s at 50k).
// The booted-server path is not timed here: there a 100k masked value also passes the owner stream's masked-value view, which costs
// tens of seconds with or without this rule (a `password:` label value of the same size too), so it hides this line's cost.
import { describe, expect, it } from "vitest";
import { redactOwnerHistory, redactOwnerZone, scanTurnText } from "./redact.ts";
import { redactEngineDiagnosticCredentials, redactSecretsForSink, redactSecretsInText } from "../shared/redact.ts";

const RUN = "!".repeat(100_000) + "x";
// the spoken form: since ARBITER arb-pwmask-r2 a `passcode:` label is the label rule's, which costs what `pin:` / `pwd:` cost on v6a
const TEXT = `Backup passcode ${RUN} done.`;
const SITES: readonly (readonly [string, (text: string) => string])[] = [
  ["owner chat redactOwnerZone", redactOwnerZone],
  ["owner history redactOwnerHistory", redactOwnerHistory],
  ["turn scan scanTurnText", text => scanTurnText(text).text],
];

describe("q1025-pwmask: a 100k-character spoken-password value costs one linear pass", () => {
  for (const [site, read] of SITES) it(`LINEAR-100K ${site}`, () => {
    const at = Date.now(), out = read(TEXT), ms = Date.now() - at;
    // reach guard: the rule ran on this site and masked the whole value
    expect(out, site).not.toContain("!!!!!!!!");
    expect(ms, `${site} took ${ms} ms`).toBeLessThan(1_500);
  }, 120_000);
});

// round 3 (ASTRA :16268, FABLE :16269, ARBITER arb-pwmask-r2 RULING.md): the labelled half of the spoken-password rule is cut; passcode is a
// label of the label rule like pin and pwd (W-LABEL, also on the shared and sink readers), values the label rule already reads keep the v6a
// output (W-KEEP), the unlabelled spoken forms are masked (W-SPOKEN), and a token holding `«redacted` is left as it is (W-SKIP).
// [group, text, owner chat + owner history output, turn scan output, (W-LABEL only) shared output, sink output]
const ROWS: readonly (readonly [string, string, string, string, string?, string?])[] = [
  ["W-LABEL", "passcode: 4471", "passcode: «redacted 4 chars»", "passcode: «redacted»", "passcode: «redacted 4 chars»", "passcode: «redacted 4 chars»"],
  ["W-LABEL", "**Passcode:** 4471 ok", "**Passcode:** «redacted 7 chars»", "**Passcode:** «redacted»", "**Passcode:** «redacted 7 chars»", "**Passcode:** «redacted 7 chars»"],
  ["W-LABEL", "**Passcode:**\n4471", "**Passcode:**\n«redacted 4 chars»", "**Passcode:**\n«redacted»", "**Passcode:**\n«redacted 4 chars»", "**Passcode:**\n«redacted 4 chars»"],
  ["W-LABEL", "Passcode: **4471**", "Passcode: **«redacted 4 chars»**", "Passcode: **«redacted»**", "Passcode: **«redacted 4 chars»**", "Passcode: **«redacted 4 chars»**"],
  ["W-LABEL", "passcode: correct horse battery, ok", "passcode: «redacted 21 chars», ok", "passcode: «redacted», ok", "passcode: «redacted 21 chars», ok", "passcode: «redacted 21 chars», ok"],
  ["W-LABEL", "\"passcode\": \"4471\"", "\"passcode\": \"«redacted 4 chars»\"", "\"passcode\": \"«redacted»\"", "\"passcode\": \"«redacted 4 chars»\"", "\"passcode\": \"«redacted 4 chars»\""],
  ["W-LABEL", "_**Passcode:**_ 4471 ok", "_**Passcode:«redacted 11 chars»", "_**Passcode:«redacted»", "_**Passcode:«redacted 11 chars»", "_**Passcode:«redacted 11 chars»"],
  ["W-LABEL", "pin: 9911 passcode: 4471", "pin: «redacted 4 chars» passcode: «redacted 4 chars»", "pin: «redacted» passcode: «redacted»", "pin: «redacted 4 chars» passcode: «redacted 4 chars»", "pin: «redacted 4 chars» passcode: «redacted 4 chars»"],
  ["W-KEEP", "Password: **hunter2**", "Password: **«redacted 7 chars»**", "Password:«redacted»"],
  ["W-KEEP", "Password: (hunter2)", "Password: («redacted 7 chars»)", "Password: «redacted»"],
  ["W-KEEP", "pwd: **hunter2**", "pwd: **«redacted 7 chars»**", "pwd: **«redacted»**"],
  ["W-KEEP", "password = **hunter2**", "password = **«redacted 7 chars»**", "password =«redacted»"],
  ["W-KEEP", "**Password:** **hunter2**", "**Password:** **«redacted 7 chars»**", "**Password:«redacted»"],
  ["W-KEEP", "**Password:**\nhunter2", "**Password:**\n«redacted 7 chars»", "**Password:«redacted»"],
  ["W-KEEP", "**Password:**", "**Password:**", "**Password:«redacted»"],
  ["W-KEEP", "password: ••••••", "password: ••••••", "password: «redacted»"],
  ["W-KEEP", "**Passcode:**", "**Passcode:**", "**Passcode:**"],
  ["W-SPOKEN", "password hunter2", "password «redacted 7 chars»", "password «redacted»"],
  ["W-SPOKEN", "my password is hunter2.", "my password is «redacted 7 chars».", "my password is «redacted»."],
  ["W-SPOKEN", "passcode 4471", "passcode «redacted 4 chars»", "passcode «redacted»"],
  ["W-SPOKEN", "password \"hunter2\" ok", "password \"«redacted 7 chars»\" ok", "password \"«redacted»\" ok"],
  ["W-SPOKEN", "password x«1234 ok", "password «redacted 6 chars» ok", "password «redacted» ok"],
  ["W-SKIP", "password is «redacted 7 chars»", "password is «redacted 7 chars»", "password is «redacted 7 chars»"],
  ["W-SKIP", "passcode **«redacted 4 chars»** ok", "passcode **«redacted 4 chars»** ok", "passcode **«redacted 4 chars»** ok"],
  ["W-SKIP", "password «redacted» ok", "password «redacted» ok", "password «redacted» ok"],
  ["W-SKIP", "forgot my password yesterday", "forgot my password yesterday", "forgot my password yesterday"],
  ["W-SKIP", "password is wrong", "password is wrong", "password is wrong"],
  ["W-SKIP", "password reset link sent", "password reset link sent", "password reset link sent"],
  ["W-SKIP", "Set a passcode on this phone, then pair again", "Set a passcode on this phone, then pair again", "Set a passcode on this phone, then pair again"],
];
describe("q1025-pwmask: labels, spoken forms and already-masked values on every reader", () => {
  for (const [group, text, owner, turn, shared, sink] of ROWS) {
    for (const [site, read] of SITES.slice(0, 2)) it(`${group} ${site} ${JSON.stringify(text)}`, () => { expect(read(text), site).toBe(owner); });
    it(`${group} turn scan ${JSON.stringify(text)}`, () => { expect(scanTurnText(text).text).toBe(turn); });
    if (shared !== undefined) it(`${group} shared ${JSON.stringify(text)}`, () => { expect(redactSecretsInText(text)).toBe(shared); });
    if (sink !== undefined) it(`${group} sink ${JSON.stringify(text)}`, () => { expect(redactSecretsForSink(text)).toBe(sink); });
  }
});

// the engine diagnostic reader (server/drivers/acp/core.ts) runs the same label rule, so `passcode:` is masked there as `pin:` is (ARBITER
// arb-pwmask-r2 DECLARED: shared, sink and diagnostic)
describe("q1025-pwmask: a passcode label on the engine diagnostic reader", () => {
  for (const [text, shown] of [["passcode: 4471", "passcode: «redacted 4 chars»"], ["pin: 9911 passcode: 4471", "pin: «redacted 4 chars» passcode: «redacted 4 chars»"]] as const)
    it(`W-LABEL diagnostic ${JSON.stringify(text)}`, () => { expect(redactEngineDiagnosticCredentials(text)).toBe(shown); });
});
