// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { SendAttemptStore } from "../send-attempt-state.ts";
import { SendStore } from "../send-store.ts";

export function finishedHistory(db: DatabaseSync, count: number, ownerId = "history", threadId = "history"): void {
  const sends = new SendStore(() => db);
  const receipts = new SendAttemptStore(db);
  const writeLine = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,1,'user','text',?,?)");
  const countFinished = () => Number(db.prepare("SELECT count(*) AS n FROM send_attempts WHERE phase='terminal' AND delivery='submitted' AND cleanup_owed=0").get()?.n);
  const before = countFinished();
  receipts.transaction(() => {
    for (let i = 0; i < count; i++) {
      const sendId = `finished-${i}`;
      const { row } = sends.accept({ kind: "bot", ownerId, threadId, sendId, fingerprint: sendId, text: "Delivered words" });
      const receipt = sends.attemptFor(row)!;
      const key = receipts.bind([receipt.attemptId], { generation: sendId, providerInstanceId: "fixture", providerTurnId: sendId })[0]!;
      const text = "Delivered words";
      sends.settleWithLine(row.seq, "delivered", sendId, () => {
        writeLine.run(threadId, sendId, text, JSON.stringify({ id: sendId, at: 1, role: "user", kind: "text", text, sendId }));
      });
      receipts.settleAttempt(key, receipts.byId(receipt.attemptId)!.revision, "completed", { binding: key, delivery: "submitted" });
      receipts.flushEffects(row.threadId, key.generation, () => {});
    }
  });
  expect(countFinished() - before).toBe(count);
}
