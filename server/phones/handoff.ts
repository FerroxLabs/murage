// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { transaction } from "../database.ts";
import { deleteContinuationRecord, readContinuationRecord } from "../decision/records.ts";
import { murageLine } from "../murage-line.ts";
import { ownerDeletedThread } from "../owner-deletions.ts";
import type { Store } from "../store.ts";
import { PHONE_COPY } from "./copy.ts";

// The lease is the receipt for one notice. A failed insert leaves it for the next start.
export function reportPhoneHandoff(key: string, threadId: string, chat: Pick<Store, "appendMessage"> | undefined): void {
  transaction(db => {
    if (readContinuationRecord(db, key) !== threadId) return;
    deleteContinuationRecord(db, key);
    if (chat && !ownerDeletedThread(db, threadId)) {
      chat.appendMessage(threadId, murageLine({ role: "bot", kind: "text", text: PHONE_COPY.mayHaveRun }));
    }
  });
}
