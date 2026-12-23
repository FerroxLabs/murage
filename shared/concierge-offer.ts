// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H67 "Meet Concierge" card. Words: title and buttons approved by Sean (11-06); N1-N5 by MAIN-RULING 2026-12-18T02:42:46Z
// (q1026-features-r2/RECOMMENDATIONS.md, _small/DESIGN-CONCIERGE-OFFER-1026.md section 7).
export const CONCIERGE_OFFER_ID = "concierge-offer";
export type ConciergeOfferPhase = "open" | "added" | "declined";
export const CONCIERGE_OFFER_WORDS = {
  title: "Meet Concierge",
  body: "It helps you set things up and answers questions about Murage. Would you like to add it?",
  add: "Add",
  notNow: "Not now",
  added: "Concierge is on your team.",
  declined: "You can add Concierge any time from the Library.",
  failed: "Couldn't add Concierge.",
  retry: "Try again",
} as const;
