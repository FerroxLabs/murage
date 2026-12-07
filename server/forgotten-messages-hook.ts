// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1023-cleanfix: what the app does when forgotten material turns out to come from messages (memory-revocation.ts forgottenMessages,
// inside the Forget's commit or the job step that ends more of its sources). One body for every process that finishes Forget work:
// the app's runner (server/index.ts) and the one-time clean-up command (server/memory-reset-hidden-rules.ts).
// Owner of this module: q1023-cleanfix. Owners of its steps: project-tables.ts markProjectDerivedStale (project lanes),
// harness/event-log.ts recordEventLogForget (event-log lane). Owner of the hook slot: memory-revocation.ts (revoke marker lanes).
import type { DatabaseSync } from "node:sqlite";
import { recordEventLogForget } from "./harness/event-log.ts";
import { initializeFluxSpaces, oweFluxMessageForget, oweFluxThreadForget } from "./flux-memory-spaces.ts";
import type { ForgottenMessagesHook } from "./memory/memory-revocation.ts";
import type { MemoryRoster } from "./memory/policy.ts";
import { projectMessagePlaces } from "./project-memory-tools.ts";
import { markProjectDerivedStale } from "./project-tables.ts";

/** What the hook reads besides the store's tables: the roster (which project holds a thread) and when a message was written. */
export interface ForgottenMessagesContext {
  roster(): MemoryRoster;
  /** When a message was written, by its key; undefined when it is no longer in its thread. */
  messageAt(db: DatabaseSync, threadId: string, messageId: string): number | undefined;
  /** A Flux forget by id was owed (GAPCHECK row 5): wake the Flux forget worker. */
  fluxForgetOwed?(): void;
}

/** The hook the app registers (forget.ts onMemoryMessagesForgotten): derived project text citing the messages goes stale (SPEC-P 15.3), and
 * the messages leave the event log too: the lines of their turn and any line carrying their text. The record that they must go commits
 * with the forget; the rewrite is a streamed background job that resumes after a crash, and until it finishes the Inspector serves none of
 * the thread's lines (harness/event-log.ts). */
export function forgottenMessagesHook(context: ForgottenMessagesContext): ForgottenMessagesHook {
  return (db, messageIds, threadOf) => {
    const places = projectMessagePlaces(db, { roster: context.roster(), messageAt: (thread, id) => context.messageAt(db, thread, id), messageIds, threadOf });
    markProjectDerivedStale(db, messageIds, messageId => places.get(messageId));
    recordEventLogForget(db, messageIds);
    // GAPCHECK row 5: the turn captures that carried these messages to Flux Memory are owed a forget by id, in this commit
    const turnOf = db.prepare("SELECT turn_id FROM memory_sources WHERE thread_id=? AND message_id=? AND turn_id IS NOT NULL LIMIT 1");
    // a capture written before receipts named their message or turn (pre-build data) carries no id to forget it by, and no time window is ever
    // trusted to place it: such a thread is forgotten WHOLE in Flux, toward deleting more, never less (MAIN-RULING 2026-11-28T16:44Z on
    // FABLE-DESIGN :9879; Murage reads no Flux memory back in 1.0.24, FLUXREAD-1024)
    initializeFluxSpaces(db);
    const idless = db.prepare("SELECT 1 AS x FROM flux_mem_receipt WHERE thread_id=? AND message_id='' AND turn_id='' LIMIT 1");
    const wholeThreads = new Set<string>();
    let owed = false;
    for (const messageId of messageIds) {
      const threadId = threadOf.get(messageId);
      if (!threadId) continue;
      const turnId = (turnOf.get(threadId, messageId) as { turn_id?: string } | undefined)?.turn_id ?? "";
      if (oweFluxMessageForget(db, threadId, messageId, String(turnId))) owed = true;
      if (!wholeThreads.has(threadId) && idless.get(threadId)) { wholeThreads.add(threadId); if (oweFluxThreadForget(db, threadId) > 0) owed = true; }
    }
    if (owed) context.fluxForgetOwed?.();
  };
}
