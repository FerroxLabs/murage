// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The first run's few words that the app's first screen itself can say. The rest (first-run-copy.ts, which takes these in
// and whose rules hold here too) is long, and loads with the cards that say it.
export const PASTED_KEY = {
  saved: "I caught that key before it reached our conversation and put it straight into secure storage. You are connected.",
  failed: "That looked like a key, so I kept it out of our conversation. It did not save though, so try it again on the key card.",
} as const;
export const SETTLED = "Done";
