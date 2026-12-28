// SPDX-License-Identifier: AGPL-3.0-or-later
// A sign-in check must never run an app action. Settings shares this policy.
export const CONNECTOR_SAFE_READS: Readonly<Record<string, { tool: string; args: Record<string, string | number | boolean> }>> = Object.freeze(Object.create(null));
export const CONNECTOR_PROBE_INTERVAL_MS = 60 * 60_000;

/** Look ahead for routines that need a fresh connection list. */
export const PREFLIGHT_LOOKAHEAD_MS = CONNECTOR_PROBE_INTERVAL_MS;
