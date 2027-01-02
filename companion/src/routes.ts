import { createChatsReaderAuthority } from "../../shared/chats-reader-proof.ts";
// What a paired device is allowed to ask for.
//
// The default is deny, and that direction is the whole point: the sidecar
// sits in front of an API it does not own and cannot see the future of. A
// route that appears in the harness later is closed to phones until someone
// decides otherwise, because the alternative is that every upstream release
// silently widens what a lost phone can reach.
//
// This file used to claim that and not do it — it listed refusals and let
// everything else under `/api/` through. In the time between writing it and
// noticing, upstream added webhook triggers, connected-app authorisation and
// routines, all of which a paired phone could drive: minting an
// internet-reachable trigger, rotating a signing secret out from under
// whatever was sending to it, disconnecting a Google account. None of that
// was a decision anyone made. It was the default.
//
// So the list below is the surface, derived from what the app actually
// calls. Adding a feature to the phone means adding its route here, on
// purpose, in a diff someone can read. That cost is the feature.

/** A refusal to send back, or null to let the request through. */
export interface Denial {
  status: number;
  error: string;
  /** Where a browser should go to get a credential. Present only on the
   * browser surface's 401, and never a redirect — the SPA's own `fetch`
   * calls must not follow a 302 into an HTML page and parse it as JSON. */
  signIn?: string;
}

/** Which door a request arrived at.
 *
 * The two are not the same surface and they never converge. `device` is a
 * native client holding a bearer token and sending no Origin. `browser` is a
 * page this sidecar served, holding a host-only cookie and sending Origin on
 * every write. A route reachable from one is not thereby reachable from the
 * other, and the two separate lists below are the whole statement of that.
 *
 * There is deliberately no default. A caller that forgets to say which door
 * it is fails to compile, which is the failure to have — the alternative is
 * a new listener inheriting the phone's surface by omission. */
export type Surface = "device" | "browser";

/** One request, reduced to what the allowlist decides on. */
export interface RouteRequest {
  path: string;
  /** Query string, used only for the bounded owner chat search. */
  search?: string;
  method: string;
  /** Whether the credential on the request resolved to a paired device. */
  authenticated: boolean;
  /** The paired device was issued through the demo door. */
  demo?: boolean;
  /** Browser session may read the chats index (demo sessions never may). Omission fails closed. */
  chatsReader?: boolean;
  /** Which door it came in at. No default: every caller states it. */
  surface: Surface;
}

/** The one companion route that crosses into full interactive desktop
 * control. Both the allowlist and capability gate consume this classifier so
 * their security decisions cannot drift apart. */
export const CLOUD_DESKTOP_JOIN_ROUTE = {
  method: "POST",
  path: /^\/api\/bots\/[\w-]+\/computer\/join$/,
} as const;

export function isCloudDesktopJoin(method: string, path: string): boolean {
  return method === CLOUD_DESKTOP_JOIN_ROUTE.method && CLOUD_DESKTOP_JOIN_ROUTE.path.test(path);
}

/** The two Inbox routes. The harness scopes them to the threads a companion
 * can see, and only believes the companion is asking when the private launch
 * proof comes with the request — so the browser door adds its own proof to
 * exactly these, alongside the cloud-desktop join (`browser.ts`). */
export function isInboxRoute(method: string, path: string): boolean {
  return (method === "GET" && path === "/api/inbox") || (method === "POST" && path === "/api/inbox/state");
}

const CALL_ROUTE = /^\/api\/bots\/[\w-]+\/(?:voice-host|call-note)$/;
/** An image upload. Bound to a conversation (`?threadId=`), the harness
 *  takes it only with the launch proof, then only for a thread the phone's
 *  sidebar shows (server/index.ts, `mayReadThread`). */
export function isImageUpload(method: string, path: string): boolean {
  return method === "POST" && path === "/api/attachments";
}
/** Presence (Plan 3a H3): a visible desktop or browser tab telling the host
 *  someone is at the desk, so phones stay quiet. The harness scopes nothing
 *  by device here — it is a single in-memory flag — but the launch proof
 *  still gates it, same as the other routes below, so a stray process on the
 *  loopback port cannot toggle it. */
export function isPresenceRoute(method: string, path: string): boolean {
  return method === "POST" && path === "/api/presence";
}
/** The single-use ticket for the call's streaming voice websocket
 *  (stream-upgrade.ts). Reads no key; returns an opaque ticket bound to the
 *  principal this door stamps. */
export const STREAM_TICKET_ROUTE = /^\/api\/voice\/stream\/ticket$/;
export const isStreamTicket = (method: string, path: string): boolean => method === "POST" && STREAM_TICKET_ROUTE.test(path);

/** Source authority for retained direct calls, under the existing paired call door. */
export const CALL_SOURCE_ROUTES = [
  /^\/api\/bots\/[\w-]+\/voice-host$/,
  /^\/api\/calls\/sessions$/,
  /^\/api\/calls\/sessions\/[\w-]{1,64}\/(?:ticket|end)$/,
  /^\/api\/tts\/call\/reply$/,
] as const;
export const isCallSourceRoute = (method: string, path: string): boolean => method === "POST" && (CALL_ROUTE.test(path) || CALL_SOURCE_ROUTES.some(route => route.test(path)));

/** A call id is a locator, never authority; the harness checks it against the proven principal. */
export function callSourceHeaders(method: string, path: string, value: unknown): Record<string, string> {
  return isCallSourceRoute(method, path) && typeof value === "string" && /^[\w-]{1,64}$/.test(value) ? { "x-murage-call-id": value } : {};
}

/** L8 receipt reads and explicit owner actions. The dispatcher checks the
 * exact conversation again; the proxy's path match never grants that subject. */
const TURN_STATE_ROUTES = [
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/turn-state$/ },
  { method: "POST", path: /^\/api\/(?:bots|groups)\/[\w-]+\/send-actions$/ },
  { method: "DELETE", path: /^\/api\/(?:bots|groups)\/[\w-]+\/queue\/[\w-]+$/ },
] as const;
const turnStateProof = (method: string, path: string) =>
  TURN_STATE_ROUTES.some(route => route.method === method && route.path.test(path));

/** Routes the harness answers only when the sidecar proves it forwarded them:
 *  the Inbox (C2), a call's two routes (C9), an image upload, and presence. */
export function needsLaunchProof(method: string, path: string): boolean {
  return (
    turnStateProof(method, path) ||
    isInboxRoute(method, path) ||
    (method === "POST" && CALL_ROUTE.test(path)) ||
    isImageUpload(method, path) ||
    isPresenceRoute(method, path) ||
    isStreamTicket(method, path) || isCallSourceRoute(method, path)
  );
}

/** Requests that speak as the owner: answering a card, and the owner's own
 * chat words. The harness takes a yes on a card (allow, allow for this task,
 * or an answer to a question), and records a message as the owner's, only
 * from the desktop or from a request carrying the launch credential, because
 * any process on the computer can reach its loopback port and the companion
 * marker alone proves nothing. A paired device is the owner, so the door
 * vouches for these here. */
export const OWNER_VOICE_ROUTES = [
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/respond$/ },
  // a press on a chat widget is the owner answering (server/index.ts mayApprove): the phone sends it with the launch proof
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/widgets\/[\w-]+\/(?:respond|reopen)$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/messages$/ },
] as const;

// Like bot Stop, these use conversation proof. Keep demo pairings out.
const PAIRED_CHAT_ROUTES = [
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/interrupt$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/earlier-run$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/earlier-run$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/start-route$/ },
] as const;

/** SWEEP-1210 SC01/SC02: owner routes the harness classes "companion" (server/route-policy.ts) that the app reaches from a paired
 * phone or browser: the share card and its Share / Don't share, the composer's share ask, a card choice, narrowing Can talk to,
 * and browser Off. Each needs the launch proof, so they sit in OWNER_DECISION_ROUTES as well as on both doors' lists; the harness
 * route still decides (owner origin, mayApprove, no widening from the phone, Off only). */
const SUGGESTED_NEXT_ROUTE = { method: "GET", path: /^\/api\/threads\/[\w-]+\/suggested-next$/ } as const;
const PHONE_OWNER_ROUTES = [
  SUGGESTED_NEXT_ROUTE,
  // What one step was asked and answered: the harness answers only the owner, in his own conversation (index.ts ownerOnlyTranscript).
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/steps\/[\w-]+\/detail$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/step-labels$/ },
  { method: "GET", path: /^\/api\/room-shares\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/room-shares\/[\w-]+\/(?:share|decline)$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/room-shares$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/room-shares$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/message-allow$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/browser-off$/ },
  // The Chief's triage card's live state (CHIEF-TRIAGE-1023): the harness answers only an owner door (inbox-access.ts), so it needs the
  // launch proof too; the door header alone claims no owner authority (FABLE :21219 HIGH-1).
  { method: "GET", path: /^\/api\/triage\/tp-[0-9a-f]{32}$/ },
  // H211 (b2) S5: the wordless Forget stamp the owner's page reads before an automatic retry, under the same gate as a send; the harness
  // answers the launch proof only (index.ts ownerSurfaceReader), never a grant.
  { method: "GET", path: /^\/api\/forget-stamp$/ },
] as const;

/** Routes the door forwards with its launch proof: owner decisions, project
 * reads, and the owner-material reads of the companion class (SPEC-P 11.1).
 *
 * Owner decisions the harness takes only with proof it is the owner
 * (server/route-policy.ts, 0.1.61): filing bots into a team decides who they
 * can reach and which brief they read, running a routine runs it with the
 * permissions it was given, a bot made without proof starts with no access,
 * a bot's profile carries the persona every turn of it reads, deleting a
 * task destroys its transcript, and watching or steering a bot's browser is
 * the owner's relay. A paired
 * device is the owner, so the door vouches for these too. */
export const OWNER_DECISION_ROUTES = [
  { method: "GET", path: /^\/api\/memory\/learning-usage$/ },
  ...TURN_STATE_ROUTES,
  // terms acceptance: the paired phone shows the same gate and accepts as the owner (the harness checks the proof)
  { method: "GET", path: /^\/api\/terms$/ },
  { method: "POST", path: /^\/api\/terms\/accept$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/viewed$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/brief$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions\/[0-9]+$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/goals$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/goals\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/board$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/board\/cards$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/board\/cards\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/activity$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/usage$/ },
  { method: "POST", path: /^\/api\/sidebar-sections$/ },
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/run$/ },
  // AMEND-13 Rule 81d: "Always allow for this routine" from the paired phone; the harness rereads the pending card
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/always-allow(?:\/remove)?$/ },
  // UX-TRUST-MOMENTS-1012 2.3.8, 2.5: Undo of a 12-hour task allowance and Settings "Clear", as the owner (the harness checks mayApprove and the thread's owner)
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/task-allow\/(?:remove|clear)$/ },
  { method: "POST", path: /^\/api\/bots$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { method: "DELETE", path: /^\/api\/(?:bots|groups)\/[\w-]+\/tasks\/[\w-]+$/ },
  // the owner's work thread for a team a bot is shared with (SPEC-X 12.1)
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/work-threads$/ },
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/browser(?:\/frame)?$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/browser$/ },
  // the room queue's reads and owner steering (SPEC-P 11.1, companion class)
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/requests$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/requests\/[\w-]+\/(?:cancel|retry)$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/control\/(?:stop|pause|resume|redirect)$/ },
  ...PHONE_OWNER_ROUTES,
] as const;

/** A phone or browser paired with the demo code is never the owner. This is the one place that says so: every header below that vouches for the
 * owner is built from the token this returns, and a demo pairing gets none. What it forwards carries the door's own header alone
 * (doorForwardHeaders), so the harness treats it as any other person who writes in a conversation. */
export function ownerProofToken<T extends string | undefined>(device: { demo?: boolean } | null | undefined, token: T): T | undefined {
  return device?.demo === true ? undefined : token;
}

/** The private launch proof to add when forwarding this request, if any. It
 * is only ever the value this door was started with, never the client's. A
 * cloud-desktop join has already been refused without a usable credential;
 * an owner-voice request without one is still forwarded, and the harness then
 * takes only a decline and records the words as unproven. */
/** Warm presence (designs/WARM-W1-1022-presence.md P-SIG 1a): the composer's warm and typing beats from a phone or a browser
 * count as the owner's input in Murage only with the launch proof. Low impact: they only warm and hold, no content, no decision. */
const WARM_INTENT_ROUTES = [
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/warm$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/typing$/ },
] as const;

export function launchProofHeaders(method: string, path: string, token: string | undefined): Record<string, string> {
  const usable = typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  if (usable && isCloudDesktopJoin(method, path)) return { "x-murage-companion-token": token };
  if (usable && (isStreamTicket(method, path) || isCallSourceRoute(method, path))) return { "x-murage-companion-token": token };
  if (usable && [...OWNER_VOICE_ROUTES, ...OWNER_DECISION_ROUTES, ...WARM_INTENT_ROUTES].some((route) => route.method === method && route.path.test(path))) return { "x-murage-companion-token": token };
  return {};
}

const RESPOND_ROUTES = [/^\/api\/threads\/[\w-]+\/respond$/, /^\/api\/bots\/[\w-]+\/respond$/, /^\/api\/inbox\/approve-all\/(?:preview|apply|surface|caution)$/];

/** True when the door holds a usable launch credential. The approval headers
 *  below mean something to the harness only beside that proof, so a door
 *  without one forwards none of them. */
export const hasLaunchCredential = (token: string | undefined): token is string => typeof token === "string" && /^[a-f0-9]{64}$/.test(token);

/** SEC-006: which paired device is answering a card, from the registry. The
 *  harness reads these only beside the launch proof. Built here, never copied
 *  from the client (forwardedHeaders is an allowlist).
 *  TODO(D15): the class is "app" only with a relay-verified attestation;
 *  until D15 lands this forwards whatever class the registry holds. */
export function approvalDeviceHeaders(method: string, path: string, identity: { id: string; cls: "app" | "browser"; key?: string } | null): Record<string, string> {
  if (method !== "POST" || !identity || !RESPOND_ROUTES.some((route) => route.test(path))) return {};
  return { "x-murage-approval-device": identity.id, "x-murage-approval-class": identity.cls, ...(identity.key ? { "x-murage-approval-key": identity.key } : {}) };
}

/** q1026-askphone (MAIN-RULING :43256): every owner route that can start a turn (OWNER_VOICE_ROUTES): a send, an edit, a Send again, a room
 *  send, a question-card answer (sent as the owner's next line). */
const BOT_SEND_ROUTE = /^\/api\/(?:bots\/[\w-]+\/(?:messages(?:\/[\w-]+\/edit)?|send-actions)|groups\/[\w-]+\/messages|threads\/[\w-]+\/respond)$/;
/** q1026-askpush: which paired device sent a chat line, from the registry, so the turn's done push can reach that phone while the
 *  owner is at the desktop (S39). The harness reads it only beside the launch proof; a client's own copy never passes (allowlist). */
export function sendDeviceHeaders(method: string, path: string, deviceId: string | undefined, cls?: "app" | "browser"): Record<string, string> {
  if (method !== "POST" || !deviceId || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId) || !BOT_SEND_ROUTE.test(path)) return {};
  // q1026-askphone: and whether it is the phone app or a browser, so a phone with phone tools off is still the asking phone
  return { "x-murage-send-device": deviceId, ...(cls ? { "x-murage-send-device-class": cls } : {}) };
}

/** Config and event streams can carry the paired installation's local owner identity. Every other request of a paired device carries
 * the same proof, so the harness records which context sent a transcript turn and shows a reader only its own context's turns
 * (q1026-h122-transcript, MAIN-RULING :27965). It claims no owner authority (companion-authority.ts pairedProfileAuthorized). */
export function pairedProfileHeaders(_method: string, _path: string, token: string | undefined): Record<string, string> {
  return hasLaunchCredential(token) ? { "x-murage-paired-profile": token } : {};
}

/** The header that tells the harness a request came through this door and not
 * from a bare loopback caller (audit C5). It carries the same launch secret as
 * `x-murage-companion-token` but claims no owner authority; the harness admits
 * conversation routes on it and keeps owner-only behaviour on the other header.
 * Always the value this door was started with, never the client's. */
export const DOOR_FORWARD_HEADER = "x-murage-door-token";
export function doorForwardHeaders(token: string | undefined): Record<string, string> {
  return typeof token === "string" && /^[a-f0-9]{64}$/.test(token) ? { [DOOR_FORWARD_HEADER]: token } : {};
}

const DEVICE_PRIVATE_READS = [
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/mcp-servers$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/skill-switch-review\/[\w-]+$/ },
] as const;

/** The owner's reads that carry a shared bot's team rows (SPEC-X 12.3):
 * the fleet and the event stream (its snapshot, live frames and replay). The
 * harness fills `sharedRows` only for a caller that proved it is the owner,
 * and the rows are the owner phone's alone, so only the device door vouches
 * for these (proxy.ts). The browser door never does: a browser session gets
 * no rows. */
export const DEVICE_OWNER_READS = [
  { method: "GET", path: /^\/api\/bots$/ },
  { method: "GET", path: /^\/api\/events$/ },
  // a conversation read again after a reload shows the owner the words the event stream showed live
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages$/ },
  // All chats and its message search answer only the owner (the device door's own allowlist above still bounds the search)
  { method: "GET", path: /^\/api\/chats$/ },
  { method: "GET", path: /^\/api\/search$/ },
  ...DEVICE_PRIVATE_READS,
] as const;

/** Approve all from the paired phone app (APPROVE-ALL-1016 7.1). The harness takes it only from the desktop app or a
 * phone app with an attested approval key (server/owner-app.ts), so the device door alone vouches for it, beside the
 * registry's approval device headers. The browser door never forwards these: every browser answers one by one. */
export const DEVICE_APPROVE_ALL_ROUTES = [
  { method: "POST", path: /^\/api\/inbox\/approve-all\/preview$/ },
  { method: "POST", path: /^\/api\/inbox\/approve-all\/apply$/ },
  { method: "POST", path: /^\/api\/inbox\/approve-all\/surface$/ },
  { method: "POST", path: /^\/api\/inbox\/approve-all\/caution$/ },
] as const;

/** Script access (server/mcp-grants.ts), for a headless install that has no
 * desktop to make a grant on (S1b review R2). The owner's OWN browser door is
 * the only door that forwards these, and only with the launch proof. A paired
 * phone's device door neither allows them nor vouches for them, and a bot or
 * script has no companion proof at all, so none of them can make or revoke a
 * grant. Kept out of OWNER_DECISION_ROUTES on purpose: that list is shared
 * with the device door, and a line added there for the browser would reach the
 * phone. */
export const OWNER_BROWSER_ONLY_ROUTES = [
  { method: "GET", path: /^\/api\/mcp-grants$/ },
  { method: "POST", path: /^\/api\/mcp-grants$/ },
  { method: "DELETE", path: /^\/api\/mcp-grants\/[\w-]+$/ },
] as const;

/** Whether this is one of the script-access routes above. */
export function isScriptAccessRoute(method: string, path: string): boolean {
  return OWNER_BROWSER_ONLY_ROUTES.some((route) => route.method === method && route.path.test(path));
}

/** The browser door's launch proof: everything `launchProofHeaders` adds, plus
 * the owner-only routes above. */
export function browserProofHeaders(method: string, path: string, token: string | undefined): Record<string, string> {
  const shared = launchProofHeaders(method, path, token);
  if (Object.keys(shared).length) return shared;
  const usable = typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  return usable && OWNER_BROWSER_ONLY_ROUTES.some((route) => route.method === method && route.path.test(path)) ? { "x-murage-companion-token": token } : {};
}

/** COMPANION-CHATS-1019: a read capability only, separate from owner-acting proof. */
export const BROWSER_CHATS_READS = [
  { method: "GET", path: /^\/api\/chats$/ },
  { method: "GET", path: /^\/api\/search$/ },
] as const;
export function chatsReaderHeaders(method: string, path: string, token: string | undefined): Record<string, string> {
  const usable = typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  return usable && (BROWSER_CHATS_READS.some(route => route.method === method && route.path.test(path)) || method === "GET" && path === "/api/events")
    ? { "x-murage-chats-reader": createChatsReaderAuthority(token).mint()! } : {};
}

/** The browser door's read of a stored picture by name: the <img> the composer
 * shows for a picture it just uploaded through this door. The upload carries the
 * launch proof (isImageUpload), and the harness shows an unsent upload only to
 * the kind of caller that sent it (server/attachment-access.ts), so the read
 * carries the same proof or the phone's own preview is a 404 until the message
 * is sent. The device door and scripts never send it, so they stay a different
 * kind. It changes nothing else: a sent picture is still shown only through a
 * conversation the caller can see. */
const ATTACHMENT_IMAGE_READ = /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i;
export function attachmentReadProofHeaders(method: string, path: string, token: string | undefined): Record<string, string> {
  return hasLaunchCredential(token) && method === "GET" && ATTACHMENT_IMAGE_READ.test(path) ? { "x-murage-companion-token": token } : {};
}

/** Both doors use the harness's URLSearchParams/Number parsing, including first-value semantics. */
export function chatsSearchBounded(search: string | undefined): boolean {
  const params = new URLSearchParams(search);
  const q = params.get("q")?.trim() ?? "";
  const limit = Number(params.get("limit") ?? "40");
  return params.get("view") === "chats" && q.length >= 3 && q.length <= 500 && Number.isInteger(limit) && limit >= 1 && limit <= 40;
}

/** The device door's launch proof: everything `launchProofHeaders` adds,
 * plus the owner's reads above. */
export function deviceProofHeaders(method: string, path: string, token: string | undefined): Record<string, string> {
  const shared = launchProofHeaders(method, path, token);
  if (Object.keys(shared).length) return shared;
  const usable = typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  return usable && [...DEVICE_OWNER_READS, ...DEVICE_APPROVE_ALL_ROUTES].some((route) => route.method === method && route.path.test(path)) ? { "x-murage-companion-token": token } : {};
}

/** The two routine routes that can carry a `runOn` field.
 *
 * Creating or amending a routine is an ordinary thing to do from a phone, but
 * `runOn: "cloud"` inside the body reaches the same provisioning call that
 * POST /api/bots/:id/computer/provision is denied for. A path-and-method
 * allowlist cannot see a body, so the proxy reads these two and applies the
 * cloud capability check itself. Running an *existing* routine is deliberately
 * not here: that routine was configured at the keyboard. */
export function isRoutineWrite(method: string, path: string): boolean {
  if (method !== "POST" && method !== "PATCH") return false;
  return /^\/api\/routines(?:\/[\w-]+)?$/.test(path);
}

/** Every request the iOS app makes, and nothing else.
 *
 * Ids are `[\w-]+`, matching the harness's own route patterns. The paths
 * arrive undecoded and are anchored at both ends, so an encoded traversal
 * fails to match and is denied rather than forwarded — the failure mode of
 * a strict pattern is a closed door, which is the one to have. */
const DEVICE_ALLOWED: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/api\/memory\/learning-usage$/ },
  ...TURN_STATE_ROUTES,
  ...CALL_SOURCE_ROUTES.map(path => ({ method: "POST", path })),
  // terms acceptance: the paired phone shows the same gate and accepts as the owner (the harness checks the proof)
  { method: "GET", path: /^\/api\/terms$/ },
  { method: "POST", path: /^\/api\/terms\/accept$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/viewed$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/brief$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions\/[0-9]+$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/goals$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/goals\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/board$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/board\/cards$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/board\/cards\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/activity$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/usage$/ },
  // configured-or-not booleans. The write side is refused below: reading
  // which providers are set up is not reading their keys.
  { method: "GET", path: /^\/api\/config$/ },
  { method: "GET", path: /^\/api\/events$/ },
  { method: "GET", path: /^\/api\/instances$/ },
  // Sidecar-owned, authenticated endpoint metadata. The proxy terminates it
  // locally; it never becomes a newly exposed harness route.
  { method: "GET", path: /^\/api\/companion\/endpoints$/ },

  // the fleet, and making a bot
  { method: "GET", path: /^\/api\/bots$/ },
  // One bot's whole record (its full description), no transcript: Settings reads it when the fleet carried a cut description, and keeps the
  // instructions field closed until it lands. The harness answers it with the fleet's visibility (server/index.ts, GET /api/bots/:id).
  { method: "GET", path: /^\/api\/bots\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/bots$/ },
  // One narrow, atomic organizer write. This can only file visible bots;
  // unlike the desktop's broad PATCH it cannot alter execution policy.
  { method: "POST", path: /^\/api\/sidebar-sections$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages$/ },
  // open the owner's work thread for a team a bot is shared with (SPEC-X 12.1)
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/work-threads$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  ...PAIRED_CHAT_ROUTES,
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/read$/ },
  // The composer's "/" menu: names and descriptions of the bot's own engine
  // commands, a read the harness scopes to bots this surface can see. The
  // commands themselves travel as ordinary POST /api/bots/:id/messages.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/engine-commands$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/always-allow$/ },
  // the card's Undo of a 12-hour task allowance, and Settings "Clear" (UX-TRUST-MOMENTS-1012 2.3.8, 2.5); never on a browser pairing
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/task-allow\/(?:remove|clear)$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  // the older tasks the roster window leaves out: a page of them, one by its thread, and whose a thread is
  { method: "GET", path: /^\/api\/(?:bots|groups)\/[\w-]+\/tasks(?:\/[\w-]+)?$/ },
  // All chats on the paired phone: a page of the owner's chats from the task records, titles and times only (no transcript); the harness lists
  // what the phone's sidebar shows. The browser has a separate, chats-only capability below.
  { method: "GET", path: /^\/api\/chats$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/owner$/ },
  // Paired-safe profile subset. The harness route itself rejects fields
  // outside identity, avatar, notifications, and voice preferences.
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/avatar\/generate$/ },
  // Full cloud desktop access. The route is narrow and the proxy applies a
  // second, per-device capability check before it reaches the harness.
  CLOUD_DESKTOP_JOIN_ROUTE,

  // rooms — making one, and talking in one
  { method: "POST", path: /^\/api\/groups$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/read$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  // a room's queue (SPEC-P 11.1): read it, cancel a waiting request, ask again
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/requests$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/requests\/[\w-]+\/(?:cancel|retry)$/ },
  // project Stop all, pause, resume, and a steering note to the lead
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/control\/(?:stop|pause|resume|redirect)$/ },

  // a transcript, its images, and answering an approval
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  // a voice note's audio: the harness serves it only to a caller that may
  // read the conversation, and only for a note that message lists
  // (`server/voice/voice-note-audio.ts`). Never a path.
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/voice-note$/ },
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/export$/ },
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/respond$/ },
  // widget press and reopen: the phone app only (owner-paired device); the harness re-checks the launch proof (mayApprove)
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/widgets\/[\w-]+\/(?:respond|reopen)$/ },
  // Approve all: the phone app only; the harness re-checks the device class and key (server/owner-app.ts)
  ...DEVICE_APPROVE_ALL_ROUTES,
  // Chat search is admitted separately below, with its query bounds checked.

  // App-owned profile images. Upload is image-only and capped at 10 MB by
  // the harness; GET is a single bare generated filename, never a path.
  { method: "POST", path: /^\/api\/attachments$/ },
  { method: "GET", path: /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i },
  // Share-sheet documents are raw, capped at 25 MiB, and stored under a
  // generated filename by the harness. The display name stays in the query;
  // only this exact upload route crosses the companion boundary.
  { method: "POST", path: /^\/api\/files$/ },

  // Renderer-neutral voice operations. Neither route reads or writes the
  // workspace ElevenLabs key; the phone receives labels or audio only.
  { method: "GET", path: /^\/api\/tts\/voices$/ },
  { method: "POST", path: /^\/api\/tts\/speak$/ },
  // Voice IN. Uploads audio and receives text; the Flux key stays on the
  // harness and never appears in a request or a response.
  { method: "POST", path: /^\/api\/voice\/transcribe$/ },
  // the single-use ticket for the streaming voice websocket (stream-upgrade.ts)
  { method: "POST", path: STREAM_TICKET_ROUTE },
  // Tidies a finished dictation (`server/voice/dictation-cleanup-route.ts`):
  // text in, text out, gated exactly like transcribe above.
  { method: "POST", path: /^\/api\/voice\/cleanup$/ },

  // Routines create ordinary tasks using an existing agent configuration.
  // Webhook management remains explicitly denied below.
  { method: "GET", path: /^\/api\/routines$/ },
  { method: "POST", path: /^\/api\/routines$/ },
  { method: "PATCH", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/run$/ },
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/always-allow(?:\/remove)?$/ },

  // Multi-account Composio management exposes opaque ids and aliases only.
  // Revocation stays on the Mac: the account DELETE route is deliberately
  // absent — a paired phone can see and add accounts, never remove one.
  { method: "GET", path: /^\/api\/connectors\/catalog$/ },
  { method: "GET", path: /^\/api\/connectors\/connected$/ },
  { method: "GET", path: /^\/api\/connectors$/ },
  ...DEVICE_PRIVATE_READS,
  ...PHONE_OWNER_ROUTES,
  // Authorising an account is also absent, for the same reason the DELETE is:
  // binding a Google or Slack account to this machine is a decision that
  // belongs at the keyboard, not on a credential that lives in a pocket.
];

/** The diagram frame's built name (`scripts/vite-render-plugin.ts`
 * `frameFileName`): sixteen lowercase hex digits of its content hash, exactly.
 * Exported because the door serves this one static page differently from the
 * shell — framed, sandboxed, never rewritten (`browser.ts` `relayStatic`). */
export const MERMAID_FRAME_FILE = /^\/mermaid-frame-[0-9a-f]{16}\.html$/;

/** The UI shell itself, served only at the browser door.
 *
 * Anchored and exact, and enumerated rather than wildcarded, for one reason
 * that is not style: the harness's static branch answers a *miss* with
 * `index.html`, `content-type: text/html`, **status 200**
 * (`server/index.ts:9124-9128`). A wildcard here would hand that 200 to a
 * service worker precaching a stale hashed asset, which then caches HTML
 * under a `.js` URL and breaks the app in a way that survives reload. An
 * unmatched static path is a 404 at this door instead.
 *
 * `/assets/` carries vite's content hashes, so the pattern is the hash
 * alphabet plus the extensions the build actually emits — not `.*`. `wasm`
 * and `mjs` are ONNX Runtime's, which the call's speech detector loads by URL
 * (`src/lib/silero-vad.ts:15-16`): the glue is imported as a module, so a
 * refused `.mjs` is a call that never hears anyone. `onnx` is here for the
 * day the model moves into the hashed tree; today's lives under `/vad/`.
 *
 * The stem allows internal dots (`(?:\.[\w-]+)*`) because vite keeps a
 * chunk's source name ahead of its hash — `purify.es-Cz4mVeUR.js` — and this
 * door 404'd it while the desktop, which does not go through this pattern,
 * worked (E4 first-paint budget, build server, d489043f). Every dot is still
 * required to be followed by at least one `[\w-]` character, so `..`, a
 * leading dot, a `/`, and a percent-encoded dot all still fail: there is no
 * empty segment this can produce.
 *
 * `browser.ts` imports this list as well as consuming it through
 * `denyReason`, because it has to know which allowed paths go to the static
 * branch and which are API. */
export const BROWSER_STATIC: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/$/ },
  { method: "GET", path: /^\/index\.html$/ },
  { method: "GET", path: /^\/assets\/[\w-]+(?:\.[\w-]+)*\.(?:js|mjs|css|woff2|svg|png|json|wasm|onnx)$/ },
  { method: "GET", path: /^\/app-icon\.svg$/ },
  { method: "GET", path: /^\/murage-logo(?:-dark)?\.png$/ },
  { method: "GET", path: /^\/favicon\.ico$/ },
  // Template artwork for the bot and team libraries: one file per catalog slug, in two sizes.
  { method: "GET", path: /^\/library-art\/[a-z0-9][a-z0-9-]*-(?:256|512)\.webp$/ },
  // The speech detector's model (`public/vad`, fetched by
  // `src/lib/silero-vad.ts:36`). One file, by name: `/vad/*` would be the
  // first wildcard on this list, and there is nothing else in there.
  { method: "GET", path: /^\/vad\/silero_vad\.onnx$/ },
  // The diagram frame (src/mermaid-frame): chat renders Mermaid inside a
  // sandboxed, opaque-origin iframe loaded from this one static page. A build
  // names it by its content, so it is 5 MB a phone downloads once per release
  // rather than once per diagram. The plain `/mermaid-frame.html` is the dev
  // server's name and is deliberately not here.
  { method: "GET", path: MERMAID_FRAME_FILE },
  // Not in `dist/` today — the vite build emits neither, measured. Listed so
  // the door does not have to change the day the PWA files land, and harmless
  // until then because a miss is a 404 here rather than the SPA fallback.
  { method: "GET", path: /^\/manifest\.webmanifest$/ },
  // The service worker. Without this entry the door 404s /sw.js, registration
  // fails silently, Chrome never fires `beforeinstallprompt`, and the phone is
  // simply never offered an install -- which looks like a working app that has
  // decided not to be installable rather than a missing route.
  { method: "GET", path: /^\/sw\.js$/ },
  // Enumerated, not `murage-[\w-]+`: this list's whole property is that
  // adding a path is a decision someone made. `maskable-` is a third
  // family, not a size — Android crops an adaptive icon and only these
  // two are drawn full-bleed for it. `180` is the one iOS reads.
  { method: "GET", path: /^\/icons\/murage-(?:180|192|512|maskable-192|maskable-512)\.png$/ },
  // SPA deep links. Enumerated, not `/.*`: these are the only client routes
  // the app has, and a wildcard would quietly re-open the SPA fallback for
  // every path the list above refuses.
  { method: "GET", path: /^\/(?:chat|rooms|routines|settings|search)(?:\/[\w-]+)?$/ },
];

/** The four routes that must never be reachable from a browser, whatever
 * else changes.
 *
 * This is the second lock. The harness itself now answers 404 to the first
 * two on any non-desktop surface (`server/index.ts:8505`, `:8534`, commit
 * 07bf5c7c) and the local-VM lifecycle has its own gate. That one is the real
 * boundary; this one exists so that a future edit to `BROWSER_ALLOWED` — the
 * kind that adds a family and takes one line — cannot re-open them by
 * accident. Checked *before* the allowlist, so allowing something here is not
 * a thing an allowlist entry can do.
 *
 * Each line is its own line on purpose. Two of these compose into arbitrary
 * code execution in two requests: `POST /api/cli-test` spawns a
 * caller-supplied path, and `PATCH /api/instances/:id` installs one as the
 * engine every later turn runs.
 *
 * 404 rather than 403, matching the harness: a 403 confirms the route is
 * here and worth attacking. */
export const BROWSER_DENIED: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/api\/cli-test$/ },
  { method: "PATCH", path: /^\/api\/instances\/[\w.-]+$/ },
  { method: "POST", path: /^\/api\/local-computer(?:\/.*)?$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/local-computer(?:\/.*)?$/ },
];

/** Every harness route the browser UI is allowed to reach.
 *
 * Written out in full rather than composed from `DEVICE_ALLOWED`, and that
 * duplication is the point: the readable diff this file exists for is per
 * surface. Sharing a list would mean a line added for the phone silently
 * appears in the browser, which is exactly the property being bought here.
 *
 * Three things in `DEVICE_ALLOWED` are deliberately absent:
 *
 *  - `POST /api/pair` and `GET /api/health` — the device door's two
 *    unauthenticated routes. The browser door has its own first contact
 *    (`GET /enter`) and terminates it before this function is reached.
 *  - `GET /api/companion/endpoints` — connection candidates for a native
 *    client choosing an address to dial. A browser already arrived.
 *
 * Plain `GET /api/search` stays absent on both surfaces. The harness scopes
 * it to visible threads for any non-desktop surface
 * (`server/index.ts:6350-6351`), which fixes the leak, but nothing yet bounds
 * plain query. Both doors admit only bounded `view=chats` searches in
 * denyReason; the browser additionally requires a non-demo session. */
const BROWSER_ALLOWED: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/api\/memory\/learning-usage$/ },
  ...TURN_STATE_ROUTES,
  // COMPANION-CHATS-1019: eligibility and page bound checked before this allowlist.
  { method: "GET", path: /^\/api\/chats$/ },
  ...CALL_SOURCE_ROUTES.map(path => ({ method: "POST", path })),
  // terms acceptance: the paired phone shows the same gate and accepts as the owner (the harness checks the proof)
  { method: "GET", path: /^\/api\/terms$/ },
  { method: "POST", path: /^\/api\/terms\/accept$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/viewed$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/brief$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/project\/brief\/versions\/[0-9]+$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/goals$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/project\/goals\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/board$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/board\/cards$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/board\/cards\/[\w-]+$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/activity$/ },
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/usage$/ },
  // Authenticated owner relay; the harness checks bot visibility and profile ownership.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/browser(?:\/frame)?$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/browser$/ },
  ...PHONE_OWNER_ROUTES,
  // Script access for a headless install (S1b R2): browser door only, with owner proof.
  ...OWNER_BROWSER_ONLY_ROUTES,
  ...BROWSER_STATIC,

  // configured-or-not booleans, and the live stream the whole app hangs off.
  { method: "GET", path: /^\/api\/config$/ },
  { method: "GET", path: /^\/api\/events$/ },
  // GET only. The PATCH on this family is half of the two-request RCE and is
  // named again in BROWSER_DENIED above.
  { method: "GET", path: /^\/api\/instances$/ },

  // the fleet, and making a bot
  { method: "GET", path: /^\/api\/bots$/ },
  // One bot's whole record (its full description), no transcript: Settings reads it when the fleet carried a cut description, and keeps the
  // instructions field closed until it lands. The harness answers it with the fleet's visibility (server/index.ts, GET /api/bots/:id).
  { method: "GET", path: /^\/api\/bots\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/bots$/ },
  { method: "POST", path: /^\/api\/sidebar-sections$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages$/ },
  // open the owner's work thread for a team a bot is shared with (SPEC-X 12.1)
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/work-threads$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  ...PAIRED_CHAT_ROUTES,
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/read$/ },
  // The composer's "/" menu: names and descriptions of the bot's own engine
  // commands, a read the harness scopes to bots this surface can see. The
  // commands themselves travel as ordinary POST /api/bots/:id/messages.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/engine-commands$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/always-allow$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  // the older tasks the roster window leaves out: a page of them, one by its thread, and whose a thread is
  { method: "GET", path: /^\/api\/(?:bots|groups)\/[\w-]+\/tasks(?:\/[\w-]+)?$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/owner$/ },
  // The narrow profile patch, not the desktop's broad PATCH /api/bots/:id.
  { method: "PATCH", path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/avatar\/generate$/ },
  // Same route, same per-device capability check. `browser.ts` applies the
  // identical gate the device proxy does before this can be reached.
  CLOUD_DESKTOP_JOIN_ROUTE,

  // rooms — making one, and talking in one
  { method: "POST", path: /^\/api\/groups$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/read$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "PATCH", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  // a room's queue (SPEC-P 11.1): read it, cancel a waiting request, ask again
  { method: "GET", path: /^\/api\/groups\/[\w-]+\/requests$/ },
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/requests\/[\w-]+\/(?:cancel|retry)$/ },
  // project Stop all, pause, resume, and a steering note to the lead
  { method: "POST", path: /^\/api\/groups\/[\w-]+\/project\/control\/(?:stop|pause|resume|redirect)$/ },

  // a transcript, its images, and answering an approval
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  // a voice note's audio: the harness serves it only to a caller that may
  // read the conversation, and only for a note that message lists
  // (`server/voice/voice-note-audio.ts`). Never a path.
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/voice-note$/ },
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { method: "GET", path: /^\/api\/threads\/[\w-]+\/export$/ },
  { method: "POST", path: /^\/api\/threads\/[\w-]+\/respond$/ },

  // The Inbox: what is waiting on you, and read, snooze and clear marks. The
  // harness hands a proven companion only the threads its sidebar shows, and
  // a mark can only find an item inside that list (server/inbox-access.ts).
  // Answering stays on /respond above; a mark never answers anything.
  { method: "GET", path: /^\/api\/inbox$/ },
  { method: "POST", path: /^\/api\/inbox\/state$/ },

  // attachments and share-sheet documents
  { method: "POST", path: /^\/api\/attachments$/ },
  { method: "GET", path: /^\/api\/attachments\/[\w-]+\.(?:png|jpe?g|gif|webp)$/i },
  { method: "POST", path: /^\/api\/files$/ },

  // voice out, never the workspace key
  { method: "GET", path: /^\/api\/tts\/voices$/ },
  { method: "POST", path: /^\/api\/tts\/speak$/ },
  // Splits a reply into utterances and says whether a voice is set up. It
  // reads no key and writes nothing (`server/index.ts:16460-16466`); without
  // it every spoken reply on a remote call fails before its first word.
  { method: "POST", path: /^\/api\/tts\/prepare$/ },
  // The note a call leaves in its conversation (`server/voice/call-note.ts`).
  // The harness is still the boundary: it answers only when this door adds
  // its launch proof, and only for a bot the phone's sidebar shows
  // (`server/voice/call-access.ts`).
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/call-note$/ },
  // The fast half of a call, same rule (`server/voice/voice-host-route.ts`).
  { method: "POST", path: /^\/api\/bots\/[\w-]+\/voice-host$/ },
  // voice in, same rule — and the whole reason this exists, since the browser
  // door is the surface with no native dictation helper at all
  { method: "POST", path: /^\/api\/voice\/transcribe$/ },
  // the single-use ticket for the streaming voice websocket (stream-upgrade.ts)
  { method: "POST", path: STREAM_TICKET_ROUTE },
  // dictation clean-up, same rule as transcribe
  { method: "POST", path: /^\/api\/voice\/cleanup$/ },

  // Presence (Plan 3a H3): this tab is visible, so phones stay quiet. Same
  // launch-proof rule as the routes above (server/index.ts route added in
  // H10).
  { method: "POST", path: /^\/api\/presence$/ },

  // routines
  { method: "GET", path: /^\/api\/routines$/ },
  { method: "POST", path: /^\/api\/routines$/ },
  { method: "PATCH", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "DELETE", path: /^\/api\/routines\/[\w-]+$/ },
  { method: "POST", path: /^\/api\/routines\/[\w-]+\/run$/ },

  // opaque connected-app ids and aliases. Authorising and revoking an
  // account stay at the keyboard, on this surface as on the other.
  { method: "GET", path: /^\/api\/connectors\/catalog$/ },
  { method: "GET", path: /^\/api\/connectors\/connected$/ },
  { method: "GET", path: /^\/api\/connectors$/ },

  // ── the new-bot intake, and the library it reads from ─────────────────
  //
  // Six GETs and nothing else. Every one of them ranks, counts or describes;
  // none of them installs anything, and that split is not incidental — it is
  // the same line the harness already draws. `POST /api/bots/:id/skills`,
  // `POST /api/bots/:id/skills/library` and `POST /api/bots/:id/assistant-
  // profile` install a skill, and an enabled skill is instructions the engine
  // will follow, so the harness answers 404 to all three off the desktop
  // (`server/index.ts:7823`, `:7912`). They are absent here as well, by
  // omission rather than by name, so the two locks hold independently: if the
  // harness gate were ever relaxed this list would still refuse them, and the
  // test below pins that.
  //
  // Without these six the phone does not get a degraded intake, it gets a
  // wrong one: `GET /api/bots/:id/skills` is what `bot-skill-count.ts` reads,
  // and a 404 there leaves the count at −1, which is the condition the seeded
  // quiz renders on. So the phone showed the quiz to a bot that already had
  // skills. Browse is the same story one panel over — `library/browse` is the
  // facets, `team-library/catalog` the teams, and without them the panel is
  // an empty box rather than a library.
  //
  // Deliberately still absent: `GET /api/bots/:id/skills/:name` reads a
  // SKILL.md off disk to fill the expanded row. It is a read, and a narrow
  // one, but nothing in the intake needs it and this list grows on purpose.
  { method: "GET", path: /^\/api\/bots\/[\w-]+\/skills$/ },
  { method: "GET", path: /^\/api\/library\/suggest$/ },
  { method: "GET", path: /^\/api\/library\/search$/ },
  { method: "GET", path: /^\/api\/library\/browse$/ },
  // `team-library`, not `teams` — a different family with a different
  // EXPLAINED entry. The slug pattern is the harness's own
  // (`server/index.ts:6665`), anchored, so an encoded traversal fails to
  // match and is denied rather than forwarded.
  { method: "GET", path: /^\/api\/team-library\/catalog$/ },
  { method: "GET", path: /^\/api\/team-library\/teams\/[a-z0-9][a-z0-9-]*$/ },
];

/** Route families worth naming in the refusal.
 *
 * Everything not allowed is denied either way; this only decides whether the
 * person gets a sentence or a 404. These are the ones someone might
 * reasonably expect to work from the phone, where "no route" would read as a
 * bug in the companion rather than a decision about where host configuration
 * happens. Order matters only in that the first match wins. */
const EXPLAINED: ReadonlyArray<{ path: RegExp; error: string }> = [
  { path: /^\/api\/groups\/[\w-]+\/project\/(?:budget|work-roots|work-profile)$/, error: "This needs the Murage app on your computer." },
  {
    path: /^\/api\/(companion|devices)(\/|$)/,
    // Losing the phone must not mean losing the ability to lock it out.
    error: "Phone settings are managed on your computer",
  },
  { path: /^\/api\/config$/, error: "API keys can only be changed on your computer" },
  { path: /^\/api\/local-computer(\/|$)/, error: "the Local VM is set up on your computer" },
  {
    // Creating one exposes an endpoint to the internet, and rotating a
    // secret breaks whatever was sending to it. Neither belongs on a device
    // that lives in a pocket.
    path: /^\/api\/webhooks(\/|$)/,
    error: "webhooks are set up on your computer",
  },
  { path: /^\/api\/connectors(\/|$)/, error: "connected apps are set up on your computer" },
  {
    path: /^\/api\/routines(\/|$)/,
    error: "this routine operation is only available on your computer",
  },
  { path: /^\/api\/teams(\/|$)/, error: "teams are imported and exported on your computer" },
];

/** Why this request may not go through, or null when it may.
 *
 * Default deny: the answer for anything not on the list is "no route", which
 * is what keeps a stolen token from mapping the API. An allowlist rather than
 * a blocklist is the property this whole module exists for, and the one that
 * quietly stopped being true once before. */
export function denyReason({ path, method, authenticated, surface, search, chatsReader, demo }: RouteRequest): Denial | null {
  // The execution routes, refused before anything can allow them. First, so
  // that no present or future entry in BROWSER_ALLOWED can reach them.
  if (surface === "browser" && BROWSER_DENIED.some((r) => r.method === method && r.path.test(path))) {
    return { status: 404, error: `no route: ${method} ${path}` };
  }

  if (surface === "device") {
    // Pairing is the one thing a device does before it has a credential.
    if (method === "POST" && path === "/api/pair") return null;
    // Liveness is the other: it exists to be the first thing anyone curls when
    // pairing will not work, and behind the token check it answered 401 to
    // exactly the person it was for — which reads as "broken" rather than
    // "unpaired". It discloses nothing a port scan would not.
    if (method === "GET" && path === "/api/health") return null;
  }

  if (!authenticated) {
    return surface === "browser"
      // A browser gets a place to go, not a sentence about a desktop panel.
      // 401 rather than a redirect: the app's own fetches must not follow a
      // 302 into an HTML page and try to parse it as JSON.
      ? { status: 401, error: "sign in", signIn: "/enter" }
      : { status: 401, error: "pair this device from Phone settings in Murage on your computer" };
  }

  if (demo && [SUGGESTED_NEXT_ROUTE, ...PAIRED_CHAT_ROUTES].some(route => route.method === method && route.path.test(path))) {
    return { status: 404, error: `no route: ${method} ${path}` };
  }

  if (surface === "browser" && BROWSER_CHATS_READS.some(route => route.method === method && route.path.test(path))) {
    const limit = Number(new URLSearchParams(search).get("limit") ?? "50"); // CHAT_PAGE_SIZE
    if (chatsReader !== true || path === "/api/chats" && (!Number.isInteger(limit) || limit < 1 || limit > 50)) {
      return { status: 404, error: `no route: ${method} ${path}` };
    }
  }
  if ((surface === "device" || surface === "browser") && method === "GET" && path === "/api/search" && chatsSearchBounded(search)) return null;
  const allowed = surface === "browser" ? BROWSER_ALLOWED : DEVICE_ALLOWED;
  if (allowed.some((route) => route.method === method && route.path.test(path))) return null;

  const explained = EXPLAINED.find((family) => family.path.test(path));
  if (explained) return { status: 403, error: explained.error };

  // Everything else, including routes the harness really does have. Saying
  // "no route" rather than "not allowed" keeps the sidecar from enumerating
  // the API to anyone holding a stolen token — and it is what the peer-agent
  // endpoints under /api/internal/ always got, since off this machine they
  // genuinely do not exist.
  return { status: 404, error: `no route: ${method} ${path}` };
}
