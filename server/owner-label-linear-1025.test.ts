// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-labelrule (ASTRA :16360, MAIN-RULING :16362 (1)). Owners: lane q1025-labelrule owns this witness and the label rule's trailing
// punctuation trim in shared/redact.ts (VALUE_PUNCTUATION, `trimmed`); the spoken-password rule and its witness stay q1025-pwmask's;
// rulings = MAIN.
//
// A label value of 100k characters (a punctuation run, then a letter) under each must-mask label word is read in one linear pass by
// every reader that runs the label rule: the owner's chat (redactOwnerZone, server/owner-display.ts:144), the owner's stored-history
// read (redactOwnerHistory, server/transcript-page.ts:63), the turn scan (scanTurnText, server/redact-turn.ts:73), the shared reader
// (redactSecretsInText), the sink (redactSecretsForSink) and the engine diagnostic reader (redactEngineDiagnosticCredentials,
// server/drivers/acp/core.ts). The unanchored trim `[...]+$` retried from every start of the run: 9-17 s per call at 100k on v6a and 597b0105cc.
// The masked-value recorder (server/harness/masked-values.ts:354, ownerZoneLabelValues) reads the same label rule on a latched turn.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactOwnerHistory, redactOwnerZone, scanTurnText } from "./redact.ts";
import * as redactModule from "../shared/redact.ts";
import { ownerZoneLabelValues, ownerZoneValue, redactEngineDiagnosticCredentials, redactSecretsForSink, redactSecretsInText } from "../shared/redact.ts";
import { createMaskedValueRecorder } from "./harness/masked-values.ts";

const RUN = "!".repeat(100_000) + "x";
const LABELS = ["pin:", "pwd:", "password:", "passcode:"] as const;
// an owned label (`my password:`): every reader runs the label rule on it for each of the four words (a bare `password:` with an all-punctuation
// value is not graded on the turn, shared, sink and diagnostic readers, so it never reaches the trim there)
const text = (label: string) => `my ${label} s3cret-${RUN} ok`;
const masked = (label: string) => `my ${label} «redacted 100011 chars»`;
// [reader, read, output] — the output is the one 597b0105cc and v6a give (the cost witness also pins the output byte for byte)
const READERS: readonly (readonly [string, (text: string) => string, (label: string) => string])[] = [
  ["owner chat redactOwnerZone", redactOwnerZone, masked],
  ["owner history redactOwnerHistory", redactOwnerHistory, masked],
  ["turn scan scanTurnText", text => scanTurnText(text).text, () => "«redacted»"],
  ["shared redactSecretsInText", redactSecretsInText, masked],
  ["sink redactSecretsForSink", redactSecretsForSink, masked],
  ["diagnostic redactEngineDiagnosticCredentials", redactEngineDiagnosticCredentials, label => masked(label).replace("password:", "password")],
];
const LIMIT_MS = 50;

describe("q1025-labelrule: a 100k-character label value costs one linear pass on every reader", () => {
  for (const label of LABELS) for (const [reader, read, shown] of READERS) it(`LABEL-LINEAR-100K ${label} ${reader}`, () => {
    read(`${label} 4471`); // warm the reader's code paths, so the timed call measures the rule, not first compilation
    const at = performance.now(), out = read(text(label)), ms = Math.round(performance.now() - at);
    // reach guard and output pin: the label rule ran on this reader and masked the value exactly as before the fix
    expect(out, reader).toBe(shown(label));
    expect(ms, `${label} ${reader} took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});

// an any-length history label (`token:`, `api_key:`, HISTORY_ANY_LENGTH_LABEL) is read by the owner's stored-history reader through the
// capped-token value (shared/redact.ts:371); the other readers grade it and leave it as on 597b0105cc
describe("q1025-labelrule: a 100k-character any-length label value costs one linear pass on the owner history", () => {
  for (const label of ["token:", "api_key:"]) it(`LABEL-LINEAR-100K ${label} owner history redactOwnerHistory`, () => {
    redactOwnerHistory(`${label} 4471`);
    const at = performance.now(), out = redactOwnerHistory(text(label)), ms = Math.round(performance.now() - at);
    expect(out).toBe(`my ${label} «redacted 100008 chars» ok`);
    expect(ms, `${label} owner history took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});

// LABEL-TRIM: short label values with trailing punctuation keep the output 597b0105cc and v6a give, byte for byte, on all six readers
// (the walk trims exactly the characters the regex trimmed, at the end only, and an all-punctuation value still falls back to the token).
// [text, owner chat, owner history, turn scan, shared, sink, diagnostic]; the made-up placeholder is joined at runtime (secret scanners)
const PLACEHOLDER = ["Abcd1234", "Efgh5678", "Ijkl"].join(""), TRIM_ROWS: readonly (readonly string[])[] = [
  ["pin: 4471.", "pin: «redacted 4 chars».", "pin: «redacted 4 chars».", "pin: «redacted».", "pin: «redacted 4 chars».", "pin: «redacted 4 chars».", "pin: «redacted 4 chars»."],
  ["my pwd: hunter2!?", "my pwd: «redacted 7 chars»!?", "my pwd: «redacted 7 chars»!?", "my pwd: «redacted»!?", "my pwd: «redacted 7 chars»!?", "my pwd: «redacted 7 chars»!?", "my pwd: «redacted 7 chars»!?"],
  ["password: s3cret-x)).", "password: «redacted 8 chars»)).", "password: «redacted 8 chars»)).", "«redacted»", "password: «redacted 11 chars»", "password: «redacted 8 chars»)).", "password «redacted 8 chars»))."],
  ["passcode: 4471;", "passcode: «redacted 4 chars»;", "passcode: «redacted 4 chars»;", "passcode: «redacted»;", "passcode: «redacted 4 chars»;", "passcode: «redacted 4 chars»;", "passcode: «redacted 4 chars»;"],
  ["my password: s3cret-x!!! ok", "my password: «redacted 8 chars»!!! ok", "my password: «redacted 8 chars»!!! ok", "my «redacted»!!! ok", "my password: «redacted 8 chars»!!! ok", "my password: «redacted 8 chars»!!! ok", "my password «redacted 8 chars»!!! ok"],
  ["pin: 4471`', then", "pin: «redacted 4 chars»`', then", "pin: «redacted 4 chars»`', then", "pin: «redacted»`', then", "pin: «redacted 4 chars»`', then", "pin: «redacted 4 chars»`', then", "pin: «redacted 4 chars»`', then"],
  ["the pin: 9911!!! and the pwd: hunter2.", "the pin: «redacted 4 chars»!!! and the pwd: «redacted 7 chars».", "the pin: «redacted 4 chars»!!! and the pwd: «redacted 7 chars».", "the pin: «redacted»!!! and the pwd: «redacted».", "the pin: «redacted 4 chars»!!! and the pwd: «redacted 7 chars».", "the pin: «redacted 4 chars»!!! and the pwd: «redacted 7 chars».", "the pin: «redacted 4 chars»!!! and the pwd: «redacted 7 chars»."],
  [`token: ${PLACEHOLDER}.`, "token: «redacted 20 chars».", "token: «redacted 20 chars».", "«redacted»", "token: «redacted 21 chars»", "token: «redacted 21 chars»", "token «redacted 21 chars»"],
  [`api_key: ${PLACEHOLDER}"}`, "api_key: «redacted 20 chars»\"}", "api_key: «redacted 20 chars»\"}", "«redacted»", "api_key: «redacted 22 chars»", "api_key: «redacted 20 chars»\"}", "api_key «redacted 20 chars»\"}"],
  ["**Password:** hunter2!!!", "**Password:** «redacted 7 chars»!!!", "**Password:** «redacted 7 chars»!!!", "**Password:«redacted»", "**Password: «redacted 13 chars»", "**Password: «redacted 13 chars»", "**Password: «redacted 13 chars»"],
  ["secret: correct-horse-battery-staple?!", "secret: «redacted 28 chars»?!", "secret: «redacted 28 chars»?!", "«redacted»", "secret: «redacted 30 chars»", "secret: «redacted 28 chars»?!", "secret «redacted 28 chars»?!"],
  ["pin: !!!", "pin: «redacted 3 chars»", "pin: «redacted 3 chars»", "pin: «redacted»", "pin: «redacted 3 chars»", "pin: «redacted 3 chars»", "pin: «redacted 3 chars»"],
  ["pin: 4471*", "pin: «redacted 5 chars»", "pin: «redacted 5 chars»", "pin: «redacted»", "pin: «redacted 5 chars»", "pin: «redacted 5 chars»", "pin: «redacted 5 chars»"],
  ["my pwd: hunter2**!", "my pwd: «redacted 9 chars»!", "my pwd: «redacted 9 chars»!", "my pwd: «redacted»!", "my pwd: «redacted 9 chars»!", "my pwd: «redacted 9 chars»!", "my pwd: «redacted 9 chars»!"],
  ["password: s3cret_x~.", "password: «redacted 9 chars».", "password: «redacted 9 chars».", "«redacted»", "password: «redacted 10 chars»", "password: «redacted 10 chars»", "password «redacted 10 chars»"],
  ["passcode: 4471_", "passcode: «redacted 5 chars»", "passcode: «redacted 5 chars»", "passcode: «redacted»", "passcode: «redacted 5 chars»", "passcode: «redacted 5 chars»", "passcode: «redacted 5 chars»"],
];
describe("q1025-labelrule: label values with trailing punctuation read exactly as before on every reader", () => {
  for (const [text, ...shown] of TRIM_ROWS) for (const [i, [reader, read]] of READERS.entries()) it(`LABEL-TRIM ${reader} ${JSON.stringify(text)}`, () => {
    expect(read(text!), reader).toBe(shown[i]);
  });
});

// the masked-value recorder reads the label rule on a latched turn (server/harness/masked-values.ts:354 `ownerZoneLabelValues`, and
// `ownerZoneGrade` at :353). It also records every 16 KiB window of the value and its encoded forms, so its own work is several times a
// reader's: the bound is 250 ms (the quadratic trim cost 34 s per call here on 597b0105cc).
const RECORDED = "[false,\"bound\",[[4,\"other\",null],[16384,\"other\",true],[21846,\"encoded\",null],[32768,\"encoded\",null],[16384,\"encoded\",null]]]";
const record = (value: string) => {
  const recorder = createMaskedValueRecorder();
  recorder.latch(["4471"], "hit", { carriers: [{ path: "preview.0.value", stream: "s:preview.0.value", mode: "whole", text: value }] }, "item.completed", "s");
  const view = recorder.view();
  return JSON.stringify([view.complete, view.reason, view.values.map(v => [v.norm.length, v.cls, v.shape ?? null])]);
};
describe("q1025-labelrule: the masked-value recorder reads a 100k-character label value in one linear pass", () => {
  for (const label of LABELS) it(`LABEL-LINEAR-100K ${label} recorder latch`, () => {
    record(`${label} 4471`);
    const at = performance.now(), out = record(text(label)), ms = Math.round(performance.now() - at);
    expect(out).toBe(RECORDED);
    expect(ms, `${label} recorder took ${ms} ms`).toBeLessThan(250);
  }, 120_000);
});

// GRADED-LINEAR: a graded value (not a must-mask label) is read through ownerZoneGrade -> ownerZoneValue (shared/redact.ts:230 and :232,
// both `trimmed`) by the owner's flag rule (`--token`, redact.ts:438) and query rule (`?token=`, :459) on the owner's chat, and on the
// owner history for a label that is not any-length (`--access-key`, `?access_key=`). Their value charset holds `.`, so a 100k `.` run
// then a letter stays one value and reaches both trims (597b0105cc: ~700 ms per call at 20k, the quadratic regex at :216 and again at :218).
const DOTS = ".".repeat(100_000) + "x";
const GRADED: readonly (readonly [string, string, (text: string) => string, string])[] = [
  ["owner chat redactOwnerZone --token", `run --token s3cret-${DOTS} ok`, redactOwnerZone, "run --token «redacted 100008 chars» ok"],
  ["owner chat redactOwnerZone ?token=", `see https://x.test/cb?token=s3cret-${DOTS} ok`, redactOwnerZone, "see https://x.test/cb?token=«redacted 100008 chars» ok"],
  ["owner history redactOwnerHistory --access-key", `run --access-key s3cret-${DOTS} ok`, redactOwnerHistory, "run --access-key «redacted 100008 chars» ok"],
  ["owner history redactOwnerHistory ?access_key=", `see https://x.test/cb?access_key=s3cret-${DOTS} ok`, redactOwnerHistory, "see https://x.test/cb?access_key=«redacted 100008 chars» ok"],
];
describe("q1025-labelrule: a 100k-character graded flag or query value costs one linear pass in ownerZoneValue", () => {
  for (const [name, input, read, shown] of GRADED) it(`GRADED-LINEAR-100K ${name}`, () => {
    read(input.slice(0, 40));
    const at = performance.now(), out = read(input), ms = Math.round(performance.now() - at);
    expect(out, name).toBe(shown);
    expect(ms, `${name} took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});

// GRADED-TRIM: the trailing `.` a flag or query value carries is trimmed before the grade (LABEL_FLOOR 16), so 15 letters and a `.`
// stay readable and 16 letters and a `.` are masked, on the owner's chat and on the owner history, exactly as on 597b0105cc
const GRADED_TRIM: readonly (readonly [string, (text: string) => string, string])[] = [
  ["run --token abcdefghijklmno. ok", redactOwnerZone, "run --token abcdefghijklmno. ok"],
  ["run --token abcdefghijklmnop. ok", redactOwnerZone, "run --token «redacted 17 chars» ok"],
  ["see https://x.test/cb?access_key=abcdefghijklmno. ok", redactOwnerHistory, "see https://x.test/cb?access_key=abcdefghijklmno. ok"],
  ["see https://x.test/cb?access_key=abcdefghijklmnop. ok", redactOwnerHistory, "see https://x.test/cb?access_key=«redacted 17 chars» ok"],
];
describe("q1025-labelrule: a graded flag or query value is trimmed before its grade exactly as before", () => {
  for (const [input, read, shown] of GRADED_TRIM) it(`GRADED-TRIM ${JSON.stringify(input)}`, () => {
    expect(read(input)).toBe(shown);
  });
});

// GRADED-RECORDER: the recorder grades a labelled span value through `oneToken` -> ownerZoneGrade (server/harness/masked-values.ts:352,
// then shared/redact.ts:230/:232); a 100k code span under `api key:` reaches it whole (597b0105cc: 678 ms at 16k, quadratic). Bound 250 ms
// as for the recorder rows above.
const RECORDED_SPAN = "[false,\"bound\",[[4,\"other\",null],[16383,\"other\",true],[21846,\"encoded\",null],[32768,\"encoded\",null],[16383,\"encoded\",null],[16384,\"other\",true],[21846,\"encoded\",null],[32768,\"encoded\",null],[16384,\"encoded\",null]]]";
describe("q1025-labelrule: the masked-value recorder grades a 100k-character labelled span value in one linear pass", () => {
  it("GRADED-RECORDER-100K api key: code span recorder latch", () => {
    record("api key: `4471`");
    const at = performance.now(), out = record(`api key: \`s3cret-${DOTS}\``), ms = Math.round(performance.now() - at);
    expect(out).toBe(RECORDED_SPAN);
    expect(ms, `api key: span recorder took ${ms} ms`).toBeLessThan(250);
  }, 120_000);
});

// EMPHASIS (FABLE rv-35a79c5f62 H1): ownerZoneValue's paired emphasis `^([*_~]+)(.+?)\1$` (597b0105cc shared/redact.ts:212) retried
// every split of a long leading `_` or `~` run: cubic (597b: 1.5 s at 4k, 180 s at 20k). It is now one pass (`pairedEmphasis`). A flag or
// query value holds `_` and `~`, so `--token ____x` and `?token=____x` reach it uncapped on the owner's chat and history. The 5k check runs
// first (the base finishes it in seconds and goes RED there; 100k on the base would not finish), then 100k on the same row.
const EMPHASIS: readonly (readonly [string, (n: number) => string, (text: string) => string, (n: number) => string])[] = [
  ["owner chat redactOwnerZone --token", n => `run --token ${"_".repeat(n)}x ok`, redactOwnerZone, n => `run --token «redacted ${n + 1} chars» ok`],
  ["owner chat redactOwnerZone ?token=", n => `see https://x.test/cb?token=${"~".repeat(n)}x ok`, redactOwnerZone, n => `see https://x.test/cb?token=«redacted ${n + 1} chars» ok`],
  ["owner history redactOwnerHistory --access-key", n => `run --access-key ${"_".repeat(n)}x ok`, redactOwnerHistory, n => `run --access-key «redacted ${n + 1} chars» ok`],
  ["owner history redactOwnerHistory ?access_key=", n => `see https://x.test/cb?access_key=${"_~".repeat(n / 2)}x ok`, redactOwnerHistory, n => `see https://x.test/cb?access_key=«redacted ${n + 1} chars» ok`],
];
const timed = (read: (text: string) => string, input: string) => { const at = performance.now(), out = read(input); return [out, Math.round(performance.now() - at)] as const; };
describe("q1025-labelrule: a long leading emphasis run in a graded value costs one linear pass in ownerZoneValue", () => {
  for (const [name, input, read, shown] of EMPHASIS) it(`EMPHASIS-LINEAR ${name}`, () => {
    read(input(40));
    const [out5k, ms5k] = timed(read, input(5_000));
    expect(out5k, name).toBe(shown(5_000));
    expect(ms5k, `${name} 5k took ${ms5k} ms`).toBeLessThan(LIMIT_MS);
    const [out, ms] = timed(read, input(100_000));
    expect(out, name).toBe(shown(100_000));
    expect(ms, `${name} 100k took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});

// EMPHASIS-TRIM: the paired emphasis decides the grade (LABEL_FLOOR 16) exactly as on 597b0105cc: 15 inner letters stay readable, 16 are
// masked, and `_~...~_` pairs on its longest matching run (`_`, not `_~`), so 16 inner characters `~...~` are masked
const EMPHASIS_TRIM: readonly (readonly [string, string])[] = [
  ["run --token __abcdefghijklmno__ ok", "run --token __abcdefghijklmno__ ok"],
  ["run --token __abcdefghijklmnop__ ok", "run --token «redacted 20 chars» ok"],
  ["run --token _~abcdefghijklmn~_ ok", "run --token «redacted 18 chars» ok"],
];
describe("q1025-labelrule: a paired-emphasis flag value is graded on its inner text exactly as before", () => {
  for (const [input, shown] of EMPHASIS_TRIM) it(`EMPHASIS-TRIM ${JSON.stringify(input)}`, () => {
    expect(redactOwnerZone(input)).toBe(shown);
  });
});

// EMPHASIS-EQUIV: ownerZoneValue gives what 597b0105cc's regex form gave for EVERY string of up to 9 characters over `* _ ~ a`, a
// space and a `.` (the walk and the KMP pairing are the regexes' exact results, not an approximation)
const REGEX_TRIM = /[`'")\]}>.,;:!?]+$/;
const ownerZoneValue597b = (value: string) => {
  const bare = value.trim().replace(/^[*_~]+(?=\s)/, "").trim().replace(/^[`'"([{<]+/, "").replace(REGEX_TRIM, "");
  const token = bare.split(/\s/, 1)[0] ?? "";
  return /^([*_~]+)(.+?)\1$/.exec(token)?.[2] ?? token.replace(REGEX_TRIM, "");
};
describe("q1025-labelrule: ownerZoneValue equals the 597b0105cc regex form on every short string", () => {
  it("EMPHASIS-EQUIV all strings up to 9 characters over * _ ~ a space .", () => {
    const alphabet = ["*", "_", "~", "a", " ", "."], differ: string[] = [];
    let level = [""], checked = 0;
    for (let len = 1; len <= 9; len++) {
      level = level.flatMap(s => alphabet.map(c => s + c));
      for (const s of level) { checked++; if (ownerZoneValue(s) !== ownerZoneValue597b(s)) differ.push(s); }
    }
    expect(differ.slice(0, 5), `${differ.length} of ${checked} differ`).toEqual([]);
  }, 120_000);
});

// q1025-labelrule r4 (ASTRA :16452, FABLE :16455 LATE H1, MAIN-RULING :16462 (2)). Three end-anchored scans were retried from every start
// of a long run: the recorder's word-suffix strip (server/harness/masked-values.ts:140 labelWord `\d+$`) and edge strip (:199 EDGES
// `[...]+$`, used :149 credentialLineValues and :211 lineValues), reached through maskedSpanValues :237 and labelledRegionValues :260 on
// a multi-line PEM region, and the owner label scanner (shared/redact.ts:243 OWNER_LABEL), whose name and decoration runs both take `_`.
// Each now matches only where its run starts (a lookbehind; the label name is taken whole), with the same match on every string.
// The stored-value cap (masked-values.ts:310) does not bound them: a 16k run inside the cap costs 0.5-0.7 s per latch on 47e604a17a.
const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const recordAll = (value: string) => {
  const recorder = createMaskedValueRecorder();
  recorder.latch(["4471"], "hit", { carriers: [{ path: "preview.0.value", stream: "s:preview.0.value", mode: "whole", text: value }] }, "item.completed", "s");
  const view = recorder.view();
  return JSON.stringify([view.complete, view.reason, view.values.map(v => [v.norm, v.cls, v.shape ?? null])]);
};
// LABEL-UNDERSCORE: `note: ` then 100k `_` and a letter, after a must-mask label, so every reader runs the owner label rule on it
const UNDERSCORES = `my password: s3cret ok, note: ${"_".repeat(100_000)}x`;
// [reader, read, sha of the output 47e604a17a gives, bound]
const LABEL_READERS: readonly (readonly [string, (text: string) => string, string, number])[] = [
  ["owner chat redactOwnerZone", redactOwnerZone, "da7523b01c5be5b7", LIMIT_MS],
  ["owner history redactOwnerHistory", redactOwnerHistory, "da7523b01c5be5b7", LIMIT_MS],
  ["turn scan scanTurnText", text => scanTurnText(text).text, "86b99237b9c086c7", LIMIT_MS],
  ["shared redactSecretsInText", redactSecretsInText, "da7523b01c5be5b7", LIMIT_MS],
  ["sink redactSecretsForSink", redactSecretsForSink, "da7523b01c5be5b7", LIMIT_MS],
  ["diagnostic redactEngineDiagnosticCredentials", redactEngineDiagnosticCredentials, "628dca55c26b1aa1", LIMIT_MS],
  ["recorder latch", recordAll, "f43a0cf8c11e18ad", 250],
];
describe("q1025-labelrule r4: a 100k underscore run after a label costs one linear pass on every reader", () => {
  for (const [reader, read, shown, bound] of LABEL_READERS) it(`LABEL-UNDERSCORE-100K ${reader}`, () => {
    read("my password: s3cret ok, note: __x");
    const [out, ms] = timed(read, UNDERSCORES);
    expect(sha(out), reader).toBe(shown);
    expect(ms, `${reader} took ${ms} ms`).toBeLessThan(bound);
  }, 120_000);
});
// PEM-RUN: a PEM region whose line holds a 16k run (inside the stored-value cap) then a letter, on the recorder (bound 250 ms as above;
// a plain 100k PEM body costs ~65 ms there: the recorder stores every 16 KiB window and its encoded forms)
// the PEM armor lines are built here so the test source holds no key-shaped block (secret scanners)
const BEGIN = `-----BEGIN ${"PRIVATE"} KEY-----`, END = `-----END ${"PRIVATE"} KEY-----`;
const PAD = "QUJD".repeat(21_000).slice(0, 84_000), RUN16K = 16_000;
const PEM_RUNS: readonly (readonly [string, string, string])[] = [
  ["first-line words (EDGES via lineValues :211)", `${BEGIN} a${".".repeat(RUN16K)}b ${PAD}\nMIIE\n${END}`, "773c49928ee4540b"],
  ["credential line (EDGES via credentialLineValues :149)", `${BEGIN}\nMIIE\nAAAA\nBBBB\npassword: a${".".repeat(RUN16K)}b ${PAD}\n${END}`, "db2b142c24e75fbd"],
  ["digit word (labelWord :140 via namesCredential :144)", `${BEGIN}\nMIIE ${"1".repeat(RUN16K)}x ${PAD}\n${END}`, "854ee9644bb65107"],
];
describe("q1025-labelrule r4: the recorder reads a 100k PEM region with a long run in one linear pass", () => {
  for (const [name, input, shown] of PEM_RUNS) it(`PEM-RUN-100K ${name}`, () => {
    recordAll(`${input.slice(0, 40)}\nMIIE\n${END}`);
    const [out, ms] = timed(recordAll, input);
    expect(sha(out), name).toBe(shown);
    expect(ms, `${name} took ${ms} ms`).toBeLessThan(250);
  }, 120_000);
});
// SCAN-EQUIV: the three scans give 47e604a17a's output on every short text built from their edge cases (sha of all outputs, pinned
// from 47e604a17a): the owner label rule on the owner's chat and history, and the recorder's word and edge strips on a PEM region.
// GEN-START
const strings = (alphabet: readonly string[], max: number) => {
  const out: string[] = []; let level = [""];
  for (let len = 1; len <= max; len++) { level = level.flatMap(s => alphabet.map(c => s + c)); out.push(...level); }
  return out;
};
const LABEL_TEXTS = strings(["a", "_", "-", "*", " ", ":", "=", " key", "\t", "x9"], 5).map(s => `${s} abcdefghijklmnopq1`);
const REGION_TEXTS = strings(["password2", "a.", ".b", " ", "(x1)", "token", "77", "_"], 4).map(s => `${BEGIN}\nMIIE ${s} q\nAAAA\nBBBB\n${s} zz\n${END}`);
// GEN-END
describe("q1025-labelrule r4: the label and region scans give the 47e604a17a output on every short edge-case text", () => {
  it("SCAN-EQUIV owner label rule (owner chat + history)", () => {
    expect(sha(LABEL_TEXTS.map(t => `${redactOwnerZone(t)}\u0000${redactOwnerHistory(t)}`).join("\u0001")), `${LABEL_TEXTS.length} texts`).toBe("0eef2bfa98e332fa");
  }, 120_000);
  it("SCAN-EQUIV recorder word and edge strips", () => {
    expect(sha(REGION_TEXTS.map(recordAll).join("\u0001")), `${REGION_TEXTS.length} texts`).toBe("53853ddd83a61640");
  }, 120_000);
});

// q1025-labelrule r6 (ASTRA :16693, ARBITER :16714). OWNER_LABEL (shared/redact.ts:243) takes `_` in both the label name and the
// decoration run after it, so inside a mixed run (`*_`, `_~`, `'_`) every `_` after a decoration character started an all-underscore
// label whose decoration run then scanned to the end of the run: 4.6-16.6 s per call at 100k on 22cc2f1444. A label now holds one
// character that is not `_` (or is `_` before the key/token word), so each start is tried once; the output is unchanged.
// W1 MIXED-RUN: [reader, read]; the output is pinned by sha to the 22cc2f1444 output (a must-mask label before the run, and one after it)
const MIXED_READERS: readonly (readonly [string, (text: string) => string])[] = [
  ...READERS.map(([reader, read]) => [reader, read] as const),
  ["recorder values ownerZoneLabelValues", text => JSON.stringify(ownerZoneLabelValues(text))],
  // read through the module namespace: a tree without the export (q1026-redactbuild S1 removed it) yields no values and fails at the output
  // assertion, not with a TypeError before it (ASTRA r8 precheck High 2)
  ["mandatory values forEachMandatoryOwnerValue", text => { const values: string[] = []; (redactModule as { forEachMandatoryOwnerValue?: (t: string, c: (v: string) => void) => void }).forEachMandatoryOwnerValue?.(text, v => values.push(v)); return JSON.stringify(values); }],
];
const MIXED_INPUTS: readonly (readonly [string, string])[] = ["*_", "_~", "'_"].flatMap(run => [
  [`pin: 4471 then ${run}`, `pin: 4471 ${run.repeat(50_000)}`],
  [`my password: then ${run} ok`, `my password: s3cret-x ${run.repeat(50_000)} ok`],
] as const);
// one row per MIXED_INPUTS entry, one sha per MIXED_READERS entry (in order)
const MIXED_SHOWN: readonly (readonly string[])[] = [
  ["b2afebedd29e7090", "b2afebedd29e7090", "86b99237b9c086c7", "b2afebedd29e7090", "b2afebedd29e7090", "b2afebedd29e7090", "3c4ba0d1af4b13a2", "3c4ba0d1af4b13a2"],
  ["4458ba583067044d", "4458ba583067044d", "86b99237b9c086c7", "4458ba583067044d", "4458ba583067044d", "976bc0005004cef2", "5cdc79815ef86939", "5cdc79815ef86939"],
  ["aa83ac0101996c9e", "aa83ac0101996c9e", "86b99237b9c086c7", "aa83ac0101996c9e", "aa83ac0101996c9e", "aa83ac0101996c9e", "3c4ba0d1af4b13a2", "3c4ba0d1af4b13a2"],
  ["5c3688c3d5e93085", "5c3688c3d5e93085", "86b99237b9c086c7", "5c3688c3d5e93085", "5c3688c3d5e93085", "d6978e8c241efa06", "5cdc79815ef86939", "5cdc79815ef86939"],
  ["ac9ce38e80e21692", "ac9ce38e80e21692", "86b99237b9c086c7", "ac9ce38e80e21692", "ac9ce38e80e21692", "ac9ce38e80e21692", "3c4ba0d1af4b13a2", "3c4ba0d1af4b13a2"],
  ["0d1efca5d6744ef5", "0d1efca5d6744ef5", "86b99237b9c086c7", "0d1efca5d6744ef5", "0d1efca5d6744ef5", "1eaca352ae826de6", "5cdc79815ef86939", "5cdc79815ef86939"],
];
describe("q1025-labelrule r6: a 100k mixed decoration run after a label costs one linear pass on every reader", () => {
  for (const [i, [name, input]] of MIXED_INPUTS.entries()) for (const [j, [reader, read]] of MIXED_READERS.entries()) it(`MIXED-RUN-100K ${name} ${reader}`, () => {
    read("pin: 4471 *_*_");
    const [out, ms] = timed(read, input);
    expect(sha(out), `${name} ${reader}`).toBe(MIXED_SHOWN[i]![j]);
    expect(ms, `${name} ${reader} took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});
// W2 SPACE-RUN: a label then a 100k space run: green on 22cc2f1444, guards the fix shape (a lookahead whose `_*` may match nothing
// before the key/token word rescans every space run)
const SPACES = `a: b${" ".repeat(100_000)}c`;
describe("q1025-labelrule r6: a 100k space run after a label costs one linear pass on the owner readers", () => {
  for (const [reader, read] of READERS.slice(0, 2)) it(`SPACE-RUN-100K ${reader}`, () => {
    read("a: b   c");
    const [out, ms] = timed(read, SPACES);
    expect(out, reader).toBe(SPACES);
    expect(ms, `${reader} took ${ms} ms`).toBeLessThan(LIMIT_MS);
  }, 120_000);
});
// W3 KEY-TOKEN: an all-underscore head before the key/token word is still a graded name, as on 22cc2f1444
const KEY_TOKEN: readonly (readonly [string, string])[] = [
  [`*_ key:* ${PLACEHOLDER}`, "*_ key:* «redacted 20 chars»"],
  [`*_ token:*${PLACEHOLDER} ok`, "*_ token:*«redacted 20 chars» ok"],
];
describe("q1025-labelrule r6: an underscore head before key or token is read as before on the owner readers", () => {
  for (const [input, shown] of KEY_TOKEN) for (const [reader, read] of READERS.slice(0, 2)) it(`KEY-TOKEN ${reader} ${JSON.stringify(input)}`, () => {
    expect(read(input), reader).toBe(shown);
  });
});
