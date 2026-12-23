// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 marker (MAIN-RULING 2026-12-15T23:54:44Z). Owners: the refusal of POST /api/memory/action set-aside-damaged (server/memory/settings.ts)
// = q1026-setasideoff; turning the action back on = q1026-memhold-build. While this is false the request is 409 MEMORY_SET_ASIDE_UNAVAILABLE and
// the SR07 acceptance cases that need an accepted press (memhold-set-aside-1026-api.test.ts, memhold-tool-forget-1026-api.test.ts) do not run.
// q1026-memhold-build sets it to true in the same commit that lifts the refusal, only with H1-H5 of q1026-cutreview-r2 closed, each with a
// witness, and replaces server/setasideoff-1026-api.test.ts SA1/SA2 (which assert the refusal) with its own acceptance of the press.
// The same commit switches on three places, all of them off today: (1) the refusal in server/memory/settings.ts (set-aside-damaged, 409);
// (2) this marker, which runs the press cases again; (3) the Set aside offer in server/memory/upgrade-background.ts:179 (backgroundStatus,
// setAside "available" while held), which stays withheld while the press is refused so the Memory strip shows no button that does nothing.
export const SR07_SET_ASIDE_ON = false;
