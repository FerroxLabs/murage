// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 23 (joint Fable+Astra table, Astra High "capture can recreate an unchanged recorded message"). Owners: this witness and
// the G0 capture guard (memory/capture.ts captureMessage) = MC63 (cl-fenceg2); the Forget transaction = q1025-memraw-forget; the deferred
// capture queue = its module owner (memory/capture.ts). OPEN NO-OWNER: none.
//   CAPTURE-REPLAY  a line queued for capture during index repair, recorded by a word Forget while it waits, is never a source text when
//                   the queue replays it (the replay re-reads the unchanged transcript); its clean neighbour is captured as said
//   CAPTURE-PATCH   a later patch of the recorded line (an edit of its metadata) does not bring its words back either
//   CAPTURE-APPEND  a line whose Forget record is written before its append (G2 settleWithLine) is never a source text
// Mutant: mut/capture.patch (drop the "forgotten" exclusion) turns all three RED. Made-up words only.
import { mkdirSync } from "node:fs";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { appendMessage, forgetWordsInMessages, updateMessage } from "./message-db.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { drainDeferredEvidenceCaptures } from "./memory/capture.ts";
import { setMemoryMode } from "./memory/repository.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Wexmoorle";
async function closeAll() { closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });
afterAll(async () => { await closeAll(); });

const line = (id: string, at: number, text: string) => ({ id, at, role: "user", kind: "text", text }) as unknown as Message;
/** Every stored version of the message's source: whether its payload holds the word, and its exclusion. */
const versions = (threadId: string, id: string) => (database().prepare("SELECT payload FROM memory_source_versions WHERE source_id=? ORDER BY revision")
  .all(`message:${threadId}:${id}`) as { payload: string }[]).map(row => ({ word: row.payload.includes(WORD), excluded: JSON.parse(row.payload).excluded ?? null }));
const queued = () => Number((database().prepare("SELECT count(*) AS n FROM memory_capture_deferred").get() as { n: number }).n);

it("CAPTURE-REPLAY a deferred line a word Forget recorded while it waited is never a source text; the clean neighbour is", () => {
  // the capture queue holds this chat (index repair): new lines wait in memory_capture_deferred and are re-read from the transcript later
  database().prepare("INSERT INTO memory_capture_deferred(source_id, source) VALUES (?, ?)")
    .run("message:t-cap:m-cap-gone", JSON.stringify({ id: "message:t-cap:m-cap-gone", threadId: "t-cap", messageId: "m-cap-gone", sequence: 0 }));
  appendMessage("t-cap", line("m-cap-gone", 1, `Fixture: the ${WORD} gate code is 6620.`));
  appendMessage("t-cap", line("m-cap-clean", 2, "Fixture: paint the gate green."));
  const waiting = { gone: versions("t-cap", "m-cap-gone"), clean: versions("t-cap", "m-cap-clean"), queued: queued() };
  forgetWordsInMessages([WORD], null, []);
  for (let pass = 0; pass < 4 && queued() > 0; pass++) drainDeferredEvidenceCaptures(database());
  const replayed = { gone: versions("t-cap", "m-cap-gone"), clean: versions("t-cap", "m-cap-clean"), queued: queued() };
  // CAPTURE-PATCH: an edit of the recorded line's metadata goes through captureMessage again
  updateMessage("t-cap", { ...line("m-cap-gone", 1, `Fixture: the ${WORD} gate code is 6620.`), pinned: true } as unknown as Message);
  const patched = versions("t-cap", "m-cap-gone");
  expect({ waiting, replayed, patched }).toEqual({
    waiting: { gone: [], clean: [], queued: 2 },
    replayed: { gone: [{ word: false, excluded: "forgotten" }], clean: [{ word: false, excluded: null }], queued: 0 },
    patched: [{ word: false, excluded: "forgotten" }] });
});

it("CAPTURE-APPEND a line recorded before its append is never a source text; an unrecorded line with the same words is", () => {
  recordForgetRefs(database(), [{ kind: "message", threadId: "t-app", id: "m-app-gone" }]);
  appendMessage("t-app", line("m-app-gone", 1, `Fixture: ask ${WORD} about the gate.`));
  appendMessage("t-app", line("m-app-said", 2, `Fixture: ask ${WORD} about the fence.`));
  expect({ gone: versions("t-app", "m-app-gone"), said: versions("t-app", "m-app-said") })
    .toEqual({ gone: [{ word: false, excluded: "forgotten" }], said: [{ word: true, excluded: null }] });
});
