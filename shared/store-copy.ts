// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H116 (MAIN-RULING :24383, :24387): the store apps name no way to buy, top up, upgrade or raise a paid limit, and no Flux,
// Murage or billing page. Used where text is DRAWN for a store app: the app's own views (src/lib/native-shell.ts
// storeSafeText) and the push detail the phone's notification extension shows (server/mobile-push-detail.ts).

/** Words that sell, upgrade, raise a paid limit or name a Flux, Murage or provider billing page. A sentence that only says
 *  what happened ("Your Flux credit has run out.", "needs payment") is a fact and is not matched. */
const BUYING_TEXT = /\bupgrade (?:your|in|to|now)|auto-upgrade|add (?:a )?card|billing|\btop(?:ped)?[- ]?up\b|add(?:ing)? credits?|add payment|pricing|\$\d|\boverage|\bbuy\b|\bpurchase|\braise (?:it|its|the|your)\b|fluxrouter\.ai|murage\.ai|ferroxlabs\.com/i;

/** The text with each sentence that names a way to buy or such a page left out ("" when nothing is left). */
export function withoutBuyingSentences(text: string): string {
  if (!BUYING_TEXT.test(text)) return text;
  return text.split(/(?<=[.!?])\s+/).filter(sentence => !BUYING_TEXT.test(sentence)).join(" ").trim();
}
