// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Adapted from upstream (Apache-2.0): preload browser tools for Claude turns.
import type { SendTurnInput } from "../contracts.ts";

export function claudeBrowserMount(turn: Pick<SendTurnInput, "integrations" | "preloadBrowserTools" | "prewarm">) {
  const browser = turn.integrations?.browser;
  if (!browser) return undefined;
  // Other engines have no tool-search deferral.
  return { ...browser, ...(turn.preloadBrowserTools === true && !turn.prewarm ? { alwaysLoad: true as const } : {}) };
}

/** On a Flux route the memory server and the question to the owner (8 tools, about 3,900 tokens) are offered from a turn's first request. `agents` (about 12,900) and connected
 * apps (about 5,900) would cost too much on every request and are named in the system prompt; the browser, computer and owner's own
 * servers stay on demand too. Applied to the config as written, after the relay has rebuilt it. Both names are reserved. */
const FLUX_UP_FRONT: ReadonlySet<string> = new Set(["murage-memory", "muragebox"]);
export function claudeFluxMounts(servers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, FLUX_UP_FRONT.has(name) ? { ...(server as object), alwaysLoad: true } : server]));
}
