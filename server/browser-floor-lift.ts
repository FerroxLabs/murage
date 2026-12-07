// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// When the built-in browser may lift the pay/card/password/terms floor (MAIN 1.0.24 #1): only on the owner's own typed turn (or own-channel DM) at
// No limits, and only while the turn carries no mark (any, not only the first) from outside content: a page, the web, email, another person or bot. Guests, shared threads, webhook, peer, delegation
// and routine turns never lift it. A CAPTCHA is never lifted (BuiltinFloorGate keeps it). Owners: lane q1024-paynl owns this rule and its witness;
// MAIN owns the policy (who is at No limits); the extension path keeps its own executor rule (browser-extension-executor.ts noLimits).
import { trustOriginNow } from "./decision/trust-origin.ts";
import { observeOutsideMarks, turnOutsideMark } from "./email/external-marks.ts";

/** MAIN-RULING (Codex tip audit High 1): a web page or browser mark never lifts the floor; only the owner's own request can pass. Money pushed
 *  by outside content is the edge, so the lift holds only on a turn that carries NO outside mark of any source. There is no "structural" exception:
 *  `outside tool` is also what another party's MCP tool result is marked with (outside-wire.ts) and what every turn of an engine Murage does not see
 *  in full carries (so what it read is unknown), `cloned folder` is someone else's repository, `helper` is a sub-agent's output. A marked turn keeps
 *  the floor and that step is the owner's own. A source added later keeps the floor too, since no source is listed here. */

/** Every source marked on a thread this turn, not only the first: the live mark keeps the first source, so a page mark must not hide a later email mark.
 *  The observer runs before the row is set, so a mark that finds no live row is the turn's first and starts a fresh set (the row is cleared at turn start). */
const seenSources = new Map<string, Set<string>>();
/** F32 ladder: whether any mark this turn came from something other than the bot's own browsing (same turn bounds as seenSources). */
const seenForeign = new Map<string, boolean>();
observeOutsideMarks((threadId, source, _lifecycle, site) => {
  const fresh = !turnOutsideMark(threadId) || !seenSources.has(threadId);
  if (fresh) seenSources.set(threadId, new Set());
  seenSources.get(threadId)!.add(source);
  seenForeign.set(threadId, (!fresh && seenForeign.get(threadId) === true) || !ownBrowsing(source, site));
});

/** Every outside source marked on the turn so far (the live row and every earlier one this turn). */
function turnSources(threadId: string): Set<string> {
  const row = turnOutsideMark(threadId);
  if (!row) { seenSources.delete(threadId); seenForeign.delete(threadId); }
  return new Set<string>([...(seenSources.get(threadId) ?? []), ...(row ? [row.source] : [])]);
}

/** The mount-time and per-step decision; reads the live policy and marks, never a tool argument. */
export function builtinFloorLift(turn: { threadId: string; generation: string; botId: string }): boolean {
  try {
    const origin = trustOriginNow(turn);
    return origin.kind === "owner-direct" && origin.noLimits && turnSources(turn.threadId).size === 0;
  } catch { return false; }
}

/** MAIN-RULING :16421 (1): the built-in floor trusts a step it could not read only on the owner's own typed turn (or own-channel DM). Guest,
 *  email, webhook, routine and any turn whose origin cannot be read keep the v6a floor (BuiltinFloorGate ownerTurn false). */
export function builtinOwnerTurnNow(turn: { threadId: string; generation: string; botId: string }): boolean {
  try { return trustOriginNow(turn).kind === "owner-direct"; } catch { return false; }
}

/** F32 ladder `ownerSteer` (DESIGN-JOURNEY-1024 section 2; owner q1025-browserladder): may this turn climb into, and keep acting in, the owner's
 *  signed-in browser. The owner's own turn or own routine, and no outside mark this turn other than the bot's own browsing: a page or search
 *  source, or a mark the turn's own browser route made (every command on it marks the turn `outside tool` at that site, the read that
 *  triggered the climb included). Email, another person or bot, any other tool or route, a file or any source added later keeps the turn on rung 1. */
const OWN_BROWSING = new Set(["browser page", "web page", "web search"]);
const OWN_BROWSER_ROUTE_SITE = "own-route:route:/api/internal/unified-browser";
function ownBrowsing(source: string, site: string | undefined): boolean {
  return OWN_BROWSING.has(source) || (source === "outside tool" && (site === OWN_BROWSER_ROUTE_SITE || site?.startsWith(`${OWN_BROWSER_ROUTE_SITE} rpc=`) === true));
}
const OWNER_KINDS = new Set(["owner-direct", "owner-routine-manual", "owner-routine-scheduled"]);
export function ladderSteersAsOwner(turn: { threadId: string; generation: string; botId: string }): boolean {
  try {
    if (!OWNER_KINDS.has(trustOriginNow(turn).kind)) return false;
    const row = turnOutsideMark(turn.threadId);
    turnSources(turn.threadId);
    // The live row is judged too, so a mark the observer never saw (none today) still keeps the turn on rung 1.
    if (row && !ownBrowsing(row.source, row.site)) return false;
    return seenForeign.get(turn.threadId) !== true;
  } catch { return false; }
}
