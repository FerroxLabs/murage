// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Forget reaches the copies (bot-learning batch B11, design 14: lineage).
import { beforeEach, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { captureSource } from "./capture.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { forgetMemory } from "./forget.ts";
import { forgetBotLearningData } from "./evolution-forgetting.ts";
import { applyLessonShare, setLessonRoster, suggestLessonShare } from "./lesson-sharing.ts";
import { addLesson, renderLearnedBlock } from "./lessons.ts";
import { DEFAULT_BOT_LEARNING } from "../bot-learning.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster({ bots: [{ id: "chief", threadId: "thread" }, { id: "dax", threadId: "thread-dax" }], groups: [] });
  setLessonRoster(() => [{ id: "chief", chiefOfStaff: true }, { id: "dax" }]);
});

function shared(evidenceSource: string | null) {
  transaction(db => { storeAnchorMessage(db, "thread", "m-src", "put the decision first"); captureSource(db, { id: "src", threadId: "thread", messageId: "m-src", kind: "text", speaker: "owner", outcome: "recorded", text: "put the decision first" }); });
  const db = database();
  const added = addLesson(db, { botId: "chief", text: "Lead with the decision", origin: "typed", learning: DEFAULT_BOT_LEARNING, evidence: evidenceSource ? [{ kind: "source", id: evidenceSource }] : undefined });
  if (added.status !== "applied") throw new Error(added.status);
  const share = suggestLessonShare(db, { botId: "chief", lessonId: added.lesson.id, recipients: ["dax"] });
  const copy = applyLessonShare(db, { botId: "chief", lessonId: share.id }).copies[0]!;
  return { db, source: added.lesson, copy };
}
const row = (db: ReturnType<typeof database>, id: string) => db.prepare("SELECT state,text FROM memory_lessons WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as any;

it("forgetting the source's evidence removes the copy and erases its words", () => {
  const { db, source, copy } = shared("src");
  expect(renderLearnedBlock(db, { botId: "dax", threadId: "t", ownerAudience: true, turnsSince: () => 0 }).text).toContain("Lead with the decision");
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "src" });
  expect(row(db, source.id).state).toBe("unsupported");
  // MAIN-RULING :23564 (2) "active -> unsupported, everything else -> stale" covers the copies too (q1026-revokestorm r35 3d749327ce, FABLE
  // :23648): this copy was active, so it ends unsupported like its source; Keep (lessons.ts:528) and the chips (:751) refuse both states
  expect(row(db, copy.id)).toMatchObject({ state: "unsupported", text: "" });
  expect(renderLearnedBlock(db, { botId: "dax", threadId: "t", ownerAudience: true, turnsSince: () => 0 }).text).toBe("");
});

it("a source with different evidence leaves the copy alone", () => {
  const { db, copy } = shared(null);
  transaction(d => { storeAnchorMessage(d, "thread", "m-other", "unrelated"); captureSource(d, { id: "other", threadId: "thread", messageId: "m-other", kind: "text", speaker: "owner", outcome: "recorded", text: "unrelated" }); });
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: "other" });
  expect(row(db, copy.id).state).toBe("active");
});

it("Forget this learning data on the source bot removes the copies it handed out, and leaves the recipient's own lessons", () => {
  const { db, copy } = shared(null);
  const own = addLesson(db, { botId: "dax", text: "Keep it under 100 words", origin: "typed", learning: DEFAULT_BOT_LEARNING });
  if (own.status !== "applied") throw new Error(own.status);
  forgetBotLearningData(db, DATA_DIR, "chief");
  // forgetLineageOfBot -> cascadeLineageForget: the active copy ends unsupported (MAIN-RULING :23564 (2), as above)
  expect(row(db, copy.id)).toMatchObject({ state: "unsupported", text: "" });
  expect(row(db, own.lesson.id).state).toBe("active");
  expect(db.prepare("SELECT COUNT(*) c FROM memory_lessons WHERE bot_id='chief'").get()).toMatchObject({ c: 0 });
});
