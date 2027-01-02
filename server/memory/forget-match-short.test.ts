// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ASTRA q1026-prod3 r4 pass 3: the matcher a source Forget uses for a short forgotten source in the running owner reply
// (memory/lineage-write.ts redactTurnText -> forget-match.ts shortSourceSpans). A GUARD for the scripts the booted witness
// (fence-pending-turn-routes-api.test.ts USERBUG-SEALED-MEMNOTE-SHORT-CJK, Chinese) does not run: the code is taken against any no-space
// script and against a letter of another kind, never from inside one longer word.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { forgetInSourcePayloads } from "./forget-words-places.ts";
import { evidenceEmailDerived } from "./email-derived.ts";
import { describe, expect, it } from "vitest";
import { maskSpans, shortSourceSpans, wordSpans } from "./forget-match.ts";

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

function captured(content: { text: string }) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE memory_sources (id TEXT PRIMARY KEY, scope_id TEXT, thread_id TEXT, message_id TEXT, turn_id TEXT, revision INTEGER, content_hash TEXT, kind TEXT, speaker TEXT, outcome TEXT, branch_id TEXT, state TEXT);
    CREATE TABLE memory_source_versions (source_id TEXT, revision INTEGER, content_hash TEXT, payload TEXT, created_at INTEGER, PRIMARY KEY(source_id, revision));`);
  const full = { ...content, kind: "text", speaker: "owner", outcome: "completed" }, hash = createHash("sha256").update(JSON.stringify(full)).digest("hex");
  db.prepare("INSERT INTO memory_sources VALUES('s1','scope','t1',NULL,NULL,0,?,'text','owner','completed',NULL,'active')").run(hash);
  db.prepare("INSERT INTO memory_source_versions VALUES('s1',0,?,?,0)").run(hash, JSON.stringify(full));
  return { db, text: () => (JSON.parse((db.prepare("SELECT payload FROM memory_source_versions").get() as { payload: string }).payload) as { text: string }).text };
}

it.each([
  ["quotes around the answer", '"Andy"', [["Who?", "Andy"]], [["Who?", "Andy"]]],
  ["a word after a line break", "Andy", [["Who?", "Sam\nAndy"]], [["Who?", "Sam\n****"]]],
  ["a quote inside the answer", 'say "hi"', [["What?", 'say "hi" now']], [["What?", "********** now"]]],
])("an older captured answer stays valid JSON when the Forget names %s", (_name, words, pairs, after) => {
  const source = captured({ text: "Answers (JSON):\n" + JSON.stringify(pairs) });
  forgetInSourcePayloads(source.db, text => wordSpans(text, [words]), ["t1"]);
  expect(source.text()).toBe("Answers (JSON):\n" + JSON.stringify(after));
});

it("a Forget of the word 'email' blanks it in the said text and keeps the source's externalContent mail marker", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE memory_sources (id TEXT PRIMARY KEY, scope_id TEXT, thread_id TEXT, message_id TEXT, turn_id TEXT, revision INTEGER, content_hash TEXT, kind TEXT, speaker TEXT, outcome TEXT, branch_id TEXT, state TEXT);
    CREATE TABLE memory_source_versions (source_id TEXT, revision INTEGER, content_hash TEXT, payload TEXT, created_at INTEGER, PRIMARY KEY(source_id, revision));`);
  const content = { text: "Reply to the email from the depot", kind: "text", speaker: "bot", outcome: "completed" };
  const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex"), payload = JSON.stringify({ ...content, externalContent: "email" });
  db.prepare("INSERT INTO memory_sources VALUES('s1','scope','t1',NULL,NULL,0,?,'text','bot','completed',NULL,'active')").run(hash);
  db.prepare("INSERT INTO memory_source_versions VALUES('s1',0,?,?,0)").run(hash, payload);
  forgetInSourcePayloads(db, text => wordSpans(text, ["email"]), ["t1"]);
  const after = db.prepare("SELECT payload, content_hash FROM memory_source_versions").get() as { payload: string; content_hash: string };
  const parsed = JSON.parse(after.payload) as Record<string, unknown>;
  expect({ marker: parsed.externalContent, mailDerived: evidenceEmailDerived(db, [{ sourceId: "s1", revision: 0 }]), text: parsed.text, sameLength: Buffer.byteLength(String(parsed.text)) === Buffer.byteLength(content.text),
    hashMoved: after.content_hash !== hash, sourceHash: (db.prepare("SELECT content_hash FROM memory_sources").get() as { content_hash: string }).content_hash === after.content_hash })
    .toEqual({ marker: "email", mailDerived: true, text: "Reply to the ***** from the depot", sameLength: true, hashMoved: true, sourceHash: true });
});
