// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: cl-recallleak1d owns flag invalidation and skills.ts owns the scoped evidence memo.
import { mkdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, transaction } from "./database.ts";
import { captureSource } from "./memory/capture.ts";
import { memoryState, setMemoryMode } from "./memory/repository.ts";
import { provenanceStamp } from "./memory/provenance-stamp.ts";
import { storeAnchorMessage } from "./memory/testing/anchor-message.ts";
import { procedureCandidateHash, procedureSnapshotDigest, procedureTargetDigest, type ProcedureReviewSnapshot, type ProcedureEvaluationReceipt } from "./memory/procedure-review.ts";
import { applyStagedSkillWrite, stageSkillWrite, publishEvaluatedScopedSkill, type SkillProcedureContext } from "./skills.ts";
import { createProcedurePin, preparePinnedProcedures, readProcedureBundle } from "./procedure-bundles.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
const botId = "scoped-fixture", name = "checked-method", THREAD = "flag-source-thread", LINE = "flag-line";
const CANARY = "Fixture lantern method stays cobalt";
const md = (body: string) => `---\nname: ${name}\ndescription: Checked method\n---\n${body}\n`;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); setMemoryMode("capture"); });
function ownerEdit(body: string) {
  const stage = stageSkillWrite(botId, { action: "create", source: "learn:owner-fixture", files: [{ path: "SKILL.md", content: md(body) }] });
  if ("error" in stage) throw Error(stage.error);
  const result = applyStagedSkillWrite(botId, stage.id); if ("error" in result) throw Error(result.error);
}
/** The owner's chat line the method was learned from, captured; as a source, or as the evidence of an owner record. */
function evidence(kind: "source" | "record") {
  const id = `message:${THREAD}:${LINE}`;
  storeAnchorMessage(database(), THREAD, LINE, CANARY, "user");
  transaction(db => captureSource(db, { id, threadId: THREAD, messageId: LINE, kind: "text", speaker: "owner", outcome: "recorded", text: CANARY }));
  const scopeId = String(database().prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(id)!.scope_id);
  if (kind === "source") return { kind: "source" as const, id, revision: 1, scopeId, text: CANARY, speaker: "owner", outcome: "recorded" };
  database().prepare("INSERT INTO memory_records VALUES('flag-method',1,?,'procedure',?,'owner-statement','active',0,1,NULL,NULL,1)").run(scopeId, CANARY);
  database().prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES('flag-method',1,?,1,0,?)").run(id, CANARY.length);
  return { kind: "record" as const, id: "flag-method", revision: 1, scopeId, text: CANARY, speaker: "owner-statement", outcome: "owner-correction" };
}
/** The method published for the owner's audience on that evidence (scoped-procedure-skills.test.ts proposal). */
function published(kind: "source" | "record") {
  ownerEdit("GLOBAL METHOD");
  const item = evidence(kind), context: SkillProcedureContext = { audienceKey: `bot:${botId}:owner`, allowedScopeIds: [item.scopeId] };
  const pin = createProcedurePin(botId, "review", [], [], undefined, context, { ownerTurn: true, shipped: () => true }), base = readProcedureBundle(botId, "review", pin).imported[0]!;
  const state = memoryState();
  const snapshot: ProcedureReviewSnapshot = { requestId: "review:flag", scopeId: item.scopeId, target: { kind: "skill", scopeId: item.scopeId, ownerId: botId, artifactId: name, baseRevision: base.revision!, threadId: "review", bundleId: pin.bundleId }, evidenceDigest: procedureCandidateHash(JSON.stringify([item])), policyRevision: state.policyRevision, deletionEpoch: state.deletionEpoch, learningRevision: 1, evidence: [item], outcomeBasis: "source-reported" };
  const candidate = md(CANARY), receipt: ProcedureEvaluationReceipt = { id: "receipt:flag", requestId: snapshot.requestId, snapshotDigest: procedureSnapshotDigest(snapshot), targetDigest: procedureTargetDigest(snapshot.target), evidenceDigest: snapshot.evidenceDigest, candidate, candidateHash: procedureCandidateHash(candidate), evaluator: "fixture-evaluator", decision: "accepted", heldout: { corpusDigest: "a".repeat(64), untouched: true, cases: 2, baseline: 0, candidate: 1, regressions: 0 }, budgetRespected: true, cancelled: false };
  publishEvaluatedScopedSkill(snapshot, receipt, context);
  return context;
}
/** What the next turn's prompt points the engine at: the pinned SKILL.md, or the refusal. */
function prepared(threadId: string, context: SkillProcedureContext, pin = createProcedurePin(botId, threadId, [], [], undefined, context, { ownerTurn: true, shipped: () => true })) {
  try {
    const out = preparePinnedProcedures(botId, threadId, pin, true, context);
    const file = /Read (".*")\./.exec(out.importedPrompt);
    return { pin, text: out.importedPrompt + (file ? readFileSync(JSON.parse(file[1]!), "utf8") : "") };
  } catch (error) { return { pin, text: (error as Error).message }; }
}
const flagByUpdate = (value = true) => database().prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json(?)) WHERE thread_id=? AND id=?").run(JSON.stringify(value), THREAD, LINE);
const flagByReplace = (value = true) => database().prepare("INSERT OR REPLACE INTO messages(thread_id,id,at,role,kind,text,json,seq) SELECT thread_id,id,at,role,kind,text,json_set(json,'$.withheldFromBots',json(?)),seq FROM messages WHERE thread_id=? AND id=?").run(JSON.stringify(value), THREAD, LINE);

for (const kind of ["source", "record"] as const) for (const [writer, flag] of [["UPDATE", flagByUpdate], ["INSERT OR REPLACE", flagByReplace]] as const) {
  it(`P-1 warm: ${kind} evidence flagged withheld by ${writer} leaves the pinned prompt (copyOf unchanged, the approval cached)`, () => {
    const context = published(kind);
    // the approval is warm: the same pin prepared twice at one stamp
    const first = prepared("next", context);
    expect(first.text).toContain(CANARY);
    expect(prepared("next", context, first.pin).text).toContain(CANARY);
    const stamp = provenanceStamp(database());
    flag();
    const moved = provenanceStamp(database());
    expect(prepared("next", context, first.pin).text).not.toContain(CANARY);
    expect(prepared("later", context).text).not.toContain(CANARY);
    expect(moved, "the flag write moves the counter the evidence memo is keyed on").not.toBe(stamp);
    flag(false);
    expect(prepared("restored", context).text).toContain(CANARY);
  });
  it(`P-2 cold: ${kind} evidence flagged withheld by ${writer} before any check on the connection is not in the pinned prompt`, () => {
    const context = published(kind);
    closeDatabase();
    flag();
    expect(prepared("next", context).text).not.toContain(CANARY);
  });
}
it("P-3: an unrelated line write keeps the counter (the memo survives ordinary writing); the flag still takes the method out", () => {
  const context = published("source");
  expect(prepared("next", context).text).toContain(CANARY);
  const stamp = provenanceStamp(database());
  storeAnchorMessage(database(), THREAD, "unrelated", "Another line", "user");
  database().prepare("UPDATE messages SET json=json_set(json,'$.text','edited') WHERE thread_id=? AND id='unrelated'").run(THREAD);
  database().prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('false')) WHERE thread_id=? AND id='unrelated'").run(THREAD);
  expect(provenanceStamp(database())).toBe(stamp);
  flagByUpdate();
  expect(provenanceStamp(database())).not.toBe(stamp);
  expect(prepared("flagged", context).text).not.toContain(CANARY);
});
