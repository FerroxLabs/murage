// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ASTRA q1026-prod3 r4 pass 3: the matcher a source Forget uses for a short forgotten source in the running owner reply
// (memory/lineage-write.ts redactTurnText -> forget-match.ts shortSourceSpans). A GUARD for the scripts the booted witness
// (fence-pending-turn-routes-api.test.ts USERBUG-SEALED-MEMNOTE-SHORT-CJK, Chinese) does not run: the code is taken against any no-space
// script and against a letter of another kind, never from inside one longer word.
import { describe, expect, it } from "vitest";
import { maskSpans, shortSourceSpans } from "./forget-match.ts";

const scrub = (text: string, source: string) => maskSpans(text, shortSourceSpans(text, [source]), "[removed]");

describe("a short forgotten source in a reply", () => {
  it.each([
    ["Chinese", "您的验证码是Q7ZX4K。", "Q7ZX4K", "您的验证码是[removed]。"],
    ["Japanese", "コードはQ7ZX4Kです", "Q7ZX4K", "コードは[removed]です"],
    ["Korean", "코드는Q7ZX4K입니다", "Q7ZX4K", "코드는[removed]입니다"],
    ["Thai", "รหัสQ7ZX4Kครับ", "Q7ZX4K", "รหัส[removed]ครับ"],
    // OPUS rv on 5d15d11690: the prolonged sound mark is script Common (its script extensions are Hiragana and Katakana)
    ["Japanese after a prolonged sound mark", "ユーザーQ7ZX4K", "Q7ZX4K", "ユーザー[removed]"],
    ["Tibetan", "ཨང་གྲངས་Q7ZX4Kཡིན", "Q7ZX4K", "ཨང་གྲངས་[removed]ཡིན"],
    ["Bopomofo", "ㄅㄆQ7ZX4K", "Q7ZX4K", "ㄅㄆ[removed]"],
    ["a Chinese name", "我叫Kaito。", "Kaito", "我叫[removed]。"],
    ["digits after letters", "PIN123456 ok", "123456", "PIN[removed] ok"],
    ["full-width and another case", "ｑ７ＺＸ４Ｋ ok", "Q7ZX4K", "[removed] ok"],
    ["alone", "Q7ZX4K", "Q7ZX4K", "[removed]"],
  ])("is removed: %s", (_label, text, source, expected) => {
    expect(scrub(text, source)).toBe(expected);
  });
  it.each([
    ["inside a longer word", "concatenate", "cat"],
    ["inside a longer number", "1234567", "123456"],
    ["before a letter of a spaced script", "Q7ZX4Kz", "Q7ZX4K"],
  ])("is never cut out of one longer word: %s", (_label, text, source) => {
    expect(scrub(text, source)).toBe(text);
  });
});
