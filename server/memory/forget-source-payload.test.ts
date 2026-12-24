// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// kept-source-payload (forget-words-places.ts forgetInSourcePayloads, Astra r8 High): the Forget blanks the said cells of a captured source
// payload and never its metadata. A forgotten word that equals the mail marker leaves externalContent "email" in place, so the source stays
// mail-derived (email-derived.ts evidenceEmailDerived); the said text loses the word with its byte length kept.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { forgetInSourcePayloads } from "./forget-words-places.ts";
import { wordSpans } from "./forget-match.ts";
import { evidenceEmailDerived } from "./email-derived.ts";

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
