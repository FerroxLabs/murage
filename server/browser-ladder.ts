// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-JOURNEY-1024 sections 2, 3 and 5 (F32, 1.0.25): the browser ladder. Murage picks the route and moves by itself; the owner
// never picks one and a browser problem never blocks a reply.
// Owners: the ladder decision, the route line record and the server wiring (index.ts browserIntegrationInner, the bot PATCH `chrome`
// field) = q1025-browserladder; the stored grant (browser-grant.ts) = q1024-journeybuild; the extension side = q1024-journeyind;
// rulings = MAIN; product calls and owner-facing copy = Sean.
//
// Rungs: 1 = the bot's own browser (always first), 2 = the owner's browser through Murage for Chrome, 3 = the owner's browser on
// screen (computer use, the last resort). `chrome = off` caps rungs 2 AND 3 at every level.
// Built: the admission half (which rung a turn starts on, the step-down when rung 2 cannot serve for a technical reason, the Off cap,
// the line, T3a: the owner's browser when the bot's own browser cannot start) and the climb on a rung-1 read (T1/T2, MAIN-RULING 2026-12-01T12:29:44Z: the proxy reports the floor facts, the server marks
// the turn `ladderClimbed`). Rung 3 and the fold for it are not here yet.
import type { BrowserGrant } from "./browser-grant.ts";
import { CHALLENGE_PATH_PATTERNS, CHALLENGE_TITLE_PHRASES, CHALLENGE_TITLE_PREFIXES, OAUTH_PATH_PATTERN } from "../shared/browser-floor-signatures.ts";

export type Rung = 1 | 2 | 3;

/** T3: a route cannot serve for a TECHNICAL reason (design section 2). Closed list; the ladder skips that rung. */
const TECHNICAL_CODES = new Set([
  "browser_extension_setup_required", "browser_extension_not_ready", "host_offline", "incompatible_capabilities",
  "update_murage", "binding_capacity", "release_pending", "builtin_missing", "builtin_check_failed", "builtin_restart",
  "browser_sandbox_enable", "browser_release_failed",
]);
// `connection_lost` is on the design's T3 list but is left out here on purpose: today it is the state of a binding whose step may or may not
// have happened and that waits for the owner's Resume. Moving past it is the "uncertain action" rule (design section 2 step 4), not built yet.
/** T6: the owner stopped, paused or took the browser. Never a trigger: the ladder does not move around an owner act. */
const OWNER_ACT_CODES = new Set(["paused", "handoff", "stopped"]);

export type RouteFailureKind = "technical" | "owner-act" | "other";
export function routeFailureKind(code: string | undefined): RouteFailureKind {
  if (code !== undefined && OWNER_ACT_CODES.has(code)) return "owner-act";
  if (code !== undefined && TECHNICAL_CODES.has(code)) return "technical";
  return "other";
}

/** Which rung an owner turn starts on. `ownersBrowserSelected` is the stored selection of the owner's browser (Murage for Chrome, or the
 * legacy direct attach): the standing choice until the picker is retired. An explicit Off always wins over it. */
export function admissionRung(input: { ownersBrowserSelected: boolean; grant: BrowserGrant | undefined }): { rung: 1 | 2; capped: boolean } {
  if (!input.ownersBrowserSelected) return { rung: 1, capped: false };
  if (input.grant === "off") return { rung: 1, capped: true };
  return { rung: 2, capped: false };
}

/** After rung 2 refused at admission: step down to rung 1 for this turn (T3), or stay put (an owner act, or an unlisted code). */
export function stepsDownFromOwnersBrowser(code: string | undefined): boolean {
  return routeFailureKind(code) === "technical";
}

/** T3a: the bot's own browser cannot start at admission (its engine is missing or broken, or the Linux sandbox needs enabling). */
const OWN_START_CODES = new Set(["builtin_missing", "builtin_check_failed", "builtin_restart", "browser_sandbox_enable"]);
export function ownBrowserCannotStart(code: string | undefined): boolean {
  return code !== undefined && OWN_START_CODES.has(code);
}

/** Whether the screen (rung 3) may be offered to this turn at all. Off caps it always, at every level. */
export function screenAllowed(grant: BrowserGrant | undefined): boolean {
  return grant !== "off";
}

export type RouteLineState = "stepped-down" | "no-web" | "climbed" | "blocked" | "granted" | "screen";
export type RouteLineButton = "reconnect-browser" | "set-up-browser" | "try-again" | "let-use-browser" | "undo";
/** The one server-written status line of a request (section 5). `text` is what the owner reads; `state` and `button` are for the UI.
 * `helper` is shown in the same row as the button (section 0C: the OK names the screen before the click). */
export type RouteLine = { state: RouteLineState; rung: 0 | Rung; text: string; button?: RouteLineButton; helper?: string; code?: string };
/** Section 0C: shown beside every "Let Dax use my browser" (the line's button and the Settings switch); no button without it. */
export const SCREEN_HELPER = "Includes your screen as a last resort.";

/** The line for what happened at admission, or undefined when nothing is worth a line (rung 1 simply served). */
export function admissionRouteLine(input: {
  botName: string;
  /** The coded reason rung 2 refused with, when it was tried. */
  ownersBrowserCode?: string;
  /** Whether any browser route is mounted for the turn. */
  mounted: boolean;
  /** The coded reason the bot's own browser refused with, when it did. */
  ownBrowserCode?: string;
  /** Whether a screen handover is on offer for this turn. */
  screenOffered: boolean;
  /** T3a: the owner's browser serves this turn because the bot's own browser refused with this code. */
  ownFailedCode?: string;
}): RouteLine | undefined {
  const name = input.botName;
  if (input.mounted && input.ownFailedCode !== undefined)
    return { state: "climbed", rung: 2, code: input.ownFailedCode, text: `Used your browser: ${name}'s browser didn't start.` };
  if (input.mounted && input.ownersBrowserCode !== undefined) {
    const neverSetUp = input.ownersBrowserCode === "browser_extension_setup_required";
    return { state: "stepped-down", rung: 1, code: input.ownersBrowserCode,
      text: `Used ${name}'s browser: your browser ${neverSetUp ? "isn't set up" : "isn't answering"}, so ${name} isn't signed in as you.`,
      button: neverSetUp ? "set-up-browser" : "reconnect-browser" };
  }
  if (!input.mounted && input.ownBrowserCode !== undefined && routeFailureKind(input.ownBrowserCode) === "technical" && !input.screenOffered)
    return { state: "no-web", rung: 0, code: input.ownBrowserCode, text: `${name}'s browser didn't start, so ${name} answered without the web.`, button: "try-again" };
  return undefined;
}

/** T1/T2 on a rung-1 read: what the page the bot's own browser committed says, from its URL and title only. Only `host` ever leaves the proxy. */
export type ReadTrigger = "challenge" | "login";
const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
export function readTrigger(url: unknown, title: unknown): { trigger: ReadTrigger; host: string } | undefined {
  if (typeof url !== "string") return undefined;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) return undefined;
  const host = parsed.hostname.toLowerCase();
  const folded = typeof title === "string" ? fold(title.slice(0, 300)) : "";
  if (CHALLENGE_PATH_PATTERNS.some(pattern => pattern.test(parsed.pathname))
    || (folded && (CHALLENGE_TITLE_PREFIXES.some(prefix => folded.startsWith(fold(prefix))) || CHALLENGE_TITLE_PHRASES.some(phrase => folded.includes(fold(phrase))))))
    return { trigger: "challenge", host };
  if (OAUTH_PATH_PATTERN.test(parsed.pathname)) return { trigger: "login", host };
  return undefined;
}
/** The host a floor-read names, or undefined when it is not a plain host name (nothing else is accepted from the proxy). */
export function readHost(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(value) ? value.toLowerCase() : undefined;
}
/** Section 2 stickiness: the thread's next owner turn starts on rung 2 when its last request ended there less than 30 min ago (the caller
 *  also requires climbAllowed, the grant On and the turn steering as the owner, and re-reads it on every command). */
export const STICKY_RUNG_MS = 30 * 60_000;
const ladderClock = () => Date.now();
export function stickyRung2(record: { rung: 2; at: number } | undefined): boolean {
  const age = record?.rung === 2 ? ladderClock() - record.at : -1;
  return age >= 0 && age < STICKY_RUNG_MS;
}
/** Whether a rung-1 turn may climb to the owner's browser. Only an explicit On climbs (unset is the offer, offerRouteLine; Off never). */
export function climbAllowed(input: { grant: BrowserGrant | undefined; ownerSteer: boolean }): boolean {
  return input.grant === "on" && input.ownerSteer;
}
/** The line for a climb (section 5 rows "Climbed, bot check" and "Climbed, login"). */
export function climbRouteLine(trigger: ReadTrigger, host: string): RouteLine {
  return { state: "climbed", rung: 2, text: `Used your browser: ${host} ${trigger === "challenge" ? "blocks bot browsers" : "needs your login"}.` };
}
/** What the bot reads instead of the rung-1 page once the server climbed (fixed text; the page itself is not passed on). */
export function climbToolText(host: string): string {
  return `MOVING TO THE OWNER'S BROWSER: ${host} does not serve Murage's own browser. Your next browser steps run in the owner's browser: open the page again there and carry on.`;
}
/** Section 5 row "Blocked, no higher rung" with the grant unset: the reply is delivered from rung 1 and the line offers the one-click OK. */
export function offerRouteLine(trigger: ReadTrigger, host: string, botName: string): RouteLine {
  return { state: "blocked", rung: 1, text: trigger === "challenge" ? `${host} blocks ${botName}'s browser.` : `${host} needs your login.`,
    button: "let-use-browser", helper: SCREEN_HELPER };
}
/** The row that replaces an offer after the click (section 0C); the copy says the screen only when the click stored the screen bit. */
export function grantedRouteLine(botName: string, screen: boolean): RouteLine {
  return { state: "granted", rung: 1, text: `${botName} can now use your browser${screen ? ", and your screen as a last resort" : ""}.`, button: "undo" };
}
