// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
/** What GET /api/flux-credit answers: the Flux credit left and when this computer read it, or null, tagged with the fingerprint
 *  of the key it was read with (server/flux-limits.ts). The model picker shows it. Never a key. */
export interface FluxCreditAnswer { fingerprint: string | null; credit: { usd: number; checkedAt: number } | null }
