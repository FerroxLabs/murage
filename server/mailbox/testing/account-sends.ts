// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { payloadHash, type EmailDraft } from "../../email/canonical.ts";
import { draftParts } from "../../email/send-service.ts";
import { EmailStore, type SendState } from "../../email/email-store.ts";

// Historical outbox input to the offline archive and previous-version readers.
export function historicalSend(db: DatabaseSync, inboxId: string, botId: string, state: SendState, threadId = botId, text = "") {
  const sendId = randomUUID();
  const store = new EmailStore(db);
  const now = Date.now();
  const draft: EmailDraft = { kind: "send", to: ["delivery@example.test"], cc: [], subject: "Delivery", text, attachments: [], replyTo: null };
  store.insertSend({
    sendId, botId, threadId, generation: 1, inboxId,
    kind: "send", replyMessageId: null, payloadHash: payloadHash(draft), idemSuffix: 0, state,
    summary: { to: draft.to, cc: draft.cc, subject: draft.subject, textLength: text.length, attachments: [], replySource: null },
    code: null, why: null, stopRequested: false, ownerSent: false, replaces: null, receipt: null,
    revision: 1, attempts: [], heldIds: [], approvalId: null, messageId: null, reconcileStep: 0, dueAt: now,
    createdAt: now, updatedAt: now, dispatchedAt: now, settledAt: null, deliveryNote: null,
  });
  if (text) store.putPayload(sendId, draftParts(draft));
  return sendId;
}
