// SPDX-License-Identifier: AGPL-3.0-or-later

/** A second screen can receive the first screen's decision. A successful POST alone proves no choice. */
export function approvalOutcome(outcome: unknown) {
  switch (outcome) {
    case "approved": case "added": case "allowed": case "allowed-once": return "approved";
    case "denied": case "declined": case "rejected": return "denied";
    case "unavailable": case "card": case "renewed": case "changed": case "refresh":
    case "waiting_sibling": case "retry_later": return "waiting";
    default: return "answered";
  }
}
