// SPDX-License-Identifier: AGPL-3.0-or-later
/** Display only. The answer text may be withheld on any reader's copy. */
export type SettledOutcome = 'allowed' | 'denied' | 'answered' | 'skipped' | 'expired' | 'closed' | 'unconfirmed' | 'restarted';

/** Shared by the SQL seam, guards, renderer and inventory. S0 contract. */
export const PERMISSION_CARD_KINDS = Object.freeze(['options'] as const);
export const PERMISSION_CARD_KEYS = Object.freeze([
  'requestId', 'publish', 'mcpEnable', 'emailSend', 'browserSetup',
  'routineRequest', 'skillRequest', 'folderTrust', 'approvalScope',
] as const);
export const CARD_TERMINAL_FIELDS = Object.freeze(['answered', 'answeredAt', 'dismissed', 'orphaned'] as const);
export const CARD_DISPLAY_FIELDS = Object.freeze(['title', 'subtitle', 'detail'] as const);
/** Queue producers must preserve the exact queue identity at this path. */
export const QUEUE_REF_PATHS = Object.freeze({
  email: '$.card.emailSend.sendId', routine: '$.card.routineRequest.id', publish: '$.card.publish.opId',
  skill: '$.card.skillRequest.id', mcp: '$.card.requestId', browser: '$.card.requestId',
  'host-computer': '$.card.requestId', peer: '$.card.requestId', 'event-limit': '$.card.requestId',
  image: '$.card.requestId', 'bot-access': '$.card.requestId', phone: '$.card.requestId',
  'room-share': '$.card.requestId', memory: '$.card.requestId', 'folder-trust': '$.card.requestId',
  library: '$.card.libraryAdd.id',
} as const);
/** The hash excludes mutable presentation fields and itself. Unknown fields
 * remain action-bearing. Canonical serialization and hashing belong to S1. */
export function actionProjection(card: Readonly<object>): Record<string, unknown> {
  const omitted = new Set<string>([...CARD_TERMINAL_FIELDS, ...CARD_DISPLAY_FIELDS, 'actionHash', 'held', 'answers', 'expired', 'undone',
    // 1021 Retry: the Send again status of a delivery-failed card is presentation, never action authority.
    'deliveryRetry']);
  const action = Object.fromEntries(Object.entries(card).filter(([key]) => !omitted.has(key)));
  // A question's send receipt is derived from its immutable message id. It is
  // written only with terminal settlement, never used as action authority.
  if (action.answerAsSend === true) { delete action.sendId; delete action.sentAsMessage; }
  // These are settlement receipts, never inputs to an authorized operation.
  for (const [key, fields] of [['folderTrust', ['late']]] as const) {
    const value = action[key];
    if (value && typeof value === 'object' && !Array.isArray(value))
      action[key] = Object.fromEntries(Object.entries(value).filter(([field]) => !(fields as readonly string[]).includes(field)));
  }
  return action;
}
