// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025 S6 W5b (owner: fix/1025-poll-ladder-r5; consumer: server/tts/reply-recovery-idle-1025.test.ts). Loaded into the real server with
// --import: it reports on stdout each call to ReplyState.recoverPending, so the test can tell whether the booted server runs a recovery
// clock while no thread is quarantined. It changes no behaviour: the wrapper calls the original.
import { isMainThread } from 'node:worker_threads';
if (isMainThread) {
  const { ReplyState } = await import('../tts/reply-state.ts');
  const recover = ReplyState.prototype.recoverPending;
  ReplyState.prototype.recoverPending = function (...args) { process.stdout.write('REPLY-RECOVER\n'); return recover.apply(this, args); };
}
