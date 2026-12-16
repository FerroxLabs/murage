// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR07 marker (MAIN-RULING 2026-12-15T23:54:44Z). Owners: the refusal of POST /api/memory/action set-aside-damaged (server/memory/settings.ts)
// = q1026-setasideoff; turning the action back on = q1026-memhold-build. While this is false the request is 409 MEMORY_SET_ASIDE_UNAVAILABLE and
// the SR07 acceptance cases that need an accepted press (memhold-set-aside-1026-api.test.ts, memhold-tool-forget-1026-api.test.ts) do not run.
// q1026-memhold-build sets it to true in the same commit that lifts the refusal, only with H1-H5 of q1026-cutreview-r2 closed, each with a
// witness, and replaces server/setasideoff-1026-api.test.ts SA1/SA2 (which assert the refusal) with its own acceptance of the press.
export const SR07_SET_ASIDE_ON = false;
