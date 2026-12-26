// Companion devices — the phones allowed to reach this harness over the
// network. Everything here exists because of one fact: the harness has no
// authentication at all, and it is right not to have any on 127.0.0.1. The
// loopback socket IS the credential — the same reason the app can PUT an API
// key without proving anything. The moment a second socket leaves loopback
// that assumption is gone, so a device token becomes the credential instead.
//
// Tokens follow the same write-only rule as the keys in config.json: the
// token is generated once, handed to the phone at pairing, and never stored
// — devices.json keeps only its SHA-256. A stolen devices.json is not a
// stolen fleet.
import { createHash, createHmac, createPublicKey, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, readFileSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import { pinnedStatementKeys, verifyApprovalStatement, type ApprovalAttestation } from "./relay-statement.ts";
import { approvalKeyId, PHONE_TOKEN } from "./phone-jobs-shape.ts";
import { PHONE_ASK_TOKEN } from "./phone-ask-shape.ts";
import { loadSessionSecret } from "./session-secret.ts";
import { DATA_DIR, ensureDataDir, writeFileAtomic } from "./state.ts";

/** A successor credential that has been handed out and not yet used.
 *
 * Only its hash is stored, and the plaintext is never needed again from
 * disk: it is DERIVED (`successorValue`) from the server secret, the session
 * and `generation`, so a retry of a renewal whose response was lost gets the
 * identical value back without anything usable sitting in devices.json. */
export interface PendingSuccessor {
  hash: string;
  /** The device generation it was derived at. Never reused. */
  generation: number;
  /** When it was first handed out. Refused `PENDING_TTL_MS` after this. */
  issuedAt: number;
}

/** One browser signed in against a paired device.
 *
 * A browser session is a second credential *form* for an existing device, not
 * a second identity. That is the whole reason it is stored inside the device
 * record rather than beside it: there is no second store to keep consistent,
 * so `revoke()` already kills every browser signed in on that device, and
 * `connectedDeviceTracker` already terminates their live streams. */
export interface BrowserSession {
  /** Stable across renewals and restarts, and part of what a successor is
   * derived from, so no two sessions can ever derive the same value. Not the
   * stream id `sessionId()` hands out, which is process-local and never
   * written down. */
  id: string;
  /** sha256 of the cookie value currently in use — same write-only rule as
   * `tokenHash`. */
  hash: string;
  /** "Safari on iPhone", clamped the same way a device name is. */
  label: string;
  createdAt: number;
  lastSeenAt: number;
  /** The absolute cap. Set at sign-in and moved forward when a successor is
   * committed, never past `createdAt + SESSION_MAX_LIFETIME_MS`. Use alone
   * does not move it. */
  expiresAt: number;
  /** When `hash` last became current: at sign-in, then at each commit.
   * Renewal is due `SESSION_RENEWAL_DUE_MS` after this. */
  committedAt: number;
  /** At most one successor, handed out by `renewSession` and not yet
   * presented. `hash` stays valid until it is. */
  pending?: PendingSuccessor;
}

/** Spec §3.5 "Two scoped tokens per device". Digests only, inside the device
 * record, so revoking the device and killing its tokens are one write. */
export interface PushCredentials {
  bindingId: string;
  detailHash: string;
  respondHash: string;
  issuedAt: number;
  expiresAt: number;
}

/** SEC-006: the phone's approval key, set only inside a pairing redeem that
 *  also carries an install id and a relay statement for that install and key
 *  (decision 8). Public, so not a secret; still kept off
 *  PublicDevice because the control page has no use for it. */
export interface ApprovalKey { point: string; addedAt: number; attestation: ApprovalAttestation }

/** An uncompressed P-256 point (65 bytes, 0x04 prefix, on the curve) as 87
 *  base64url characters, or undefined for anything else. */
export function cleanApprovalKey(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(raw)) return undefined;
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 65 || bytes[0] !== 4) return undefined;
  try {
    createPublicKey({ key: { kty: "EC", crv: "P-256", x: bytes.subarray(1, 33).toString("base64url"), y: bytes.subarray(33).toString("base64url") }, format: "jwk" });
    return bytes.toString("base64url"); // the canonical spelling, so the hash and the stored string agree
  } catch {
    return undefined;
  }
}

function storedAttestation(raw: unknown): ApprovalAttestation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Partial<ApprovalAttestation>;
  if (typeof a.kid !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(a.kid)) return undefined;
  if (a.platform !== "ios" && a.platform !== "android") return undefined;
  if (a.environment !== "development" && a.environment !== "production") return undefined;
  if (typeof a.issuedAt !== "number" || !Number.isFinite(a.issuedAt)) return undefined;
  return { kid: a.kid, platform: a.platform, environment: a.environment, issuedAt: a.issuedAt };
}

/** One paired phone, as it is written to disk. */
export interface DeviceRecord {
  id: string;
  name: string;
  /** sha256 of the bearer token — never the token itself */
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  /** Full interactive access to a bot's cloud desktop. Deliberately off on
   * every new and migrated device until the computer owner enables it. */
  cloudDesktopAccess: boolean;
  /** May make and revoke script access (MCP / control CLI grants) from this
   * device's browser sessions. Off on every new and migrated device until the
   * computer owner turns it on: on the desktop that owner has no need of it,
   * and on a headless box it is `murage devices script-access <id>`. A phone
   * paired by anyone with a pairing code is not thereby the owner (S1b R2). */
  scriptAccess: boolean;
  /** The app install that paired this record, when it said. Pairing again
   * with the same id replaces this record instead of taking a new slot. Not a
   * secret: it proves nothing, and pairing still needs the pairing code. */
  installId?: string;
  /** The last successor generation derived for any session on this device.
   * Only ever incremented, and written down before a successor derived from
   * it is sent, so no two successors share one — not across sessions and not
   * across a restart. */
  sessionGeneration: number;
  /** Browsers signed in against this device. Hashes only. Absent on a device
   * that has never opened one, which is what every record predating the
   * browser door looks like. */
  sessions?: BrowserSession[];
  /** The device's current detail/respond push tokens, hashes only. Absent on
   * a device that never registered for push, or whose registration expired
   * and has not been renewed. */
  push?: PushCredentials;
  /** The phone's approval public key. Written only by `redeem`, only when the
   * pairing carried an install id; no later request can add or replace it.
   * Absent on every record that predates it: such a device keeps working but
   * cannot approve a high-risk action from the phone until it pairs again. */
  approvalKey?: ApprovalKey;
  /** The phone-jobs bearer: sha256 of the token only, never the token. Absent
   * until the phone proves its approval key to the door. */
  phoneJobs?: { tokenHash: string; issuedAt: number };
  /** The share-and-ask bearer (murage_pa_): sha256 only, never the token. Absent until the phone proves its approval key with scope "ask". */
  ask?: { tokenHash: string; issuedAt: number };
  /** Counts ask mints and revokes; only grows (absent reads 0). The harness refuses any ask line from an older generation. */
  askGeneration?: number;
  /** The owner switched share and ask off for this phone: no ask token is issued until it is switched back on. */
  shareAskOff?: true;
  /** The owner asked to remove this phone and the removal has not finished (the harness did not answer, or the write failed). Saved before
   * the first removal step. While set, the phone-jobs and share-and-ask bearers do not authenticate and none is minted. Cleared only by
   * `revoke`, which drops the whole record. */
  removalPending?: true;
  /** Paired with the fixed demo code on a marked demo host. Bookkeeping for
   * the demo device cap only: it grants nothing and changes no permission. */
  demo?: true;
}

/** What the UI is allowed to see: a device without its secrets.
 *
 * `sessions` goes too. Session hashes are not credentials — you cannot sign
 * in with a digest — but they are the only thing standing between a leaked
 * devices.json and an offline guess at a cookie value, and the control page
 * has no use for them. Same rule as `tokenHash`, for the same reason. The
 * install id and the generation are bookkeeping the page has no use for
 * either. Same for `push`: a scope hash is not a credential either, but the
 * page has nothing to show for it. */
export type PublicDevice = Omit<DeviceRecord, "tokenHash" | "sessions" | "installId" | "sessionGeneration" | "push" | "approvalKey" | "phoneJobs" | "ask" | "askGeneration" | "shareAskOff"> & {
  /** Derived: the device holds an approval key, so it can be offered phone jobs. Not the key, not the token hash. */
  phoneJobsReady: boolean;
  /** Derived: "off" when the owner switched it off, "on" while the phone holds an ask token, else "not-set-up". Never the hash. */
  shareAsk: "on" | "off" | "not-set-up";
};

/** A pairing window: two short-lived credentials, deliberately single-use.
 *
 * `token` is the primary path carried inside the QR code. It has enough
 * entropy to stand on its own and is never typed or persisted. `code` is the
 * human fallback: six digits is only 1e6 possibilities, so it lives for
 * `PAIRING_TTL_MS` and no longer, dies after `MAX_PAIRING_ATTEMPTS` wrong
 * guesses, and only exists while the user is looking at the pairing screen.
 * Redeeming either burns both.
 *
 * Named rather than numbered on purpose: this comment restated the duration
 * in English for a while after the constant changed, and went on being wrong
 * because nothing recompiles a comment. A restated constant is a second copy
 * of it, and `devices.test.ts` now reads this file back to keep it the only
 * one. */
export interface PairingWindow {
  code: string;
  token: string;
  expiresAt: number;
  attemptsLeft: number;
}

/** Why a redemption failed, as a stable code rather than a sentence.
 *
 * The sentence is for the person and will be reworded; this is for the two
 * doors, which have to *behave* differently per case and must not do that by
 * matching on prose. Specifically: a wrong code is a guess and counts against
 * the door's rate limiter, while `full` is a *correct* code arriving at a full
 * fleet — locking somebody out for that would punish them for the one failure
 * they can fix at the keyboard in ten seconds.
 *
 * It is an added field on the existing `{ error }` shape, deliberately: the
 * device door (`proxy.ts`) reads `.error` and is outside this change's lane. */
export type RedeemFailure =
  /** There is no window and none of the remembered spent ones matches. */
  | "no-pairing"
  /** This exact credential existed and ran out of time. */
  | "expired"
  /** This exact credential already signed a device in. */
  | "used"
  /** This exact credential was destroyed by wrong guesses. */
  | "burned"
  /** This exact credential was still live when a newer window replaced it —
   * a fresh mint, a refresh, or "show a new code" on the computer. Distinct
   * from `expired`: it did not run out of time, it was superseded, and the
   * person is holding a code the computer has already moved past rather than
   * one that merely aged out. */
  | "replaced"
  /** A live window exists and this is not it. */
  | "wrong"
  /** The guess budget on the live window just ran out. */
  | "locked-out"
  /** Right credential, no room left in the fleet. */
  | "full"
  /** Right credential, and the registration could not be written down. */
  | "save-failed"
  /** Right credential, and the paired-device list on disk could not be read,
   * so writing a new one would replace a fleet nobody can see. */
  | "unavailable"
  /** Demo host only: this client has used up its demo attempts for now. */
  | "rate-limited"
  /** Demo host only: the demo device cap is reached. */
  | "demo-cap";

/** A window that is gone, remembered only so that presenting it again gets an
 * honest answer instead of "no pairing is in progress".
 *
 * This is the difference between a person retyping a code and being told the
 * truth — it expired, it was already used, it was guessed to death — and
 * being told something that reads as "the app forgot about pairing", which
 * sends them looking for a fault that is not there.
 *
 * Hashes, not the credentials, for the same reason `tokenHash` is a hash: this
 * lives in a long-running desktop process and there is no reason for a spent
 * credential to sit in it in the clear. And it is *forgotten* on a timer, so
 * the honest answer is not available forever — see `SPENT_MEMORY_MS`. */
interface SpentWindow {
  codeHash: string;
  tokenHash: string;
  reason: Extract<RedeemFailure, "expired" | "used" | "burned" | "replaced">;
  forgetAt: number;
}

/** A successful redemption kept only long enough for the *same* phone request
 * to recover from a lost HTTP response on another advertised address.
 *
 * The device token remains memory-only here (the durable file still contains
 * only its digest), and a replay needs both the original high-entropy pairing
 * credential and the client-generated request id. Older clients that omit a
 * request id retain the original exactly-once behaviour. */
interface PairingReplay {
  requestId: string;
  /** The device the first redemption made; revoking or signing it out ends the replay. */
  deviceId: string;
  credentialHash: string;
  /** The cleaned install id of the first request, or null. A replay is the
   * same request only from the same install. */
  installId: string | null;
  expiresAt: number;
  result: { device: PublicDevice; token: string };
}

/** How long after the first redemption the same request may be repeated and
 * get the first result back. The browser door keeps the session it opened for
 * exactly as long, so a replay and the session it returns share one deadline. */
export const PAIRING_REPLAY_MS = 5 * 60_000;

const DEVICES_FILE = join(DATA_DIR, "devices.json");
/** Per device, the highest ask generation ever revoked. Its own 0600 file so a restored older devices.json cannot undo a revoke. */
const ASK_FLOOR_FILE = join(DATA_DIR, "ask-floor.json");
export /** How long a pairing window stays open.
 *
 * It was 2 * 60_000 once, and that was measured against a flow that does not
 * exist: the person is already holding the phone with the camera open. The real flow is
 * open Phone settings on the computer, walk to the phone, unlock it, find the
 * camera, frame the code — or, when the code is relayed to another person,
 * read a message and paste a link into a browser. Every one of those took
 * longer than the window, and the failure reads as a rejection ("that pairing
 * credential is not right") rather than as an expiry, which sends people
 * hunting for a wrong password that was never wrong.
 *
 * Ten minutes changes nothing about what guards the six-digit code: that is
 * the five-attempt lockout below, which burns the window on the fifth wrong
 * guess. A longer window does not buy an attacker more attempts. It buys a
 * person time to walk across the room. */
const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_PAIRING_ATTEMPTS = 5;
/** How long a dead pairing window is remembered well enough to be explained.
 *
 * The same ten minutes the window itself lived, which is the useful span: a
 * person who was too slow, or whose code was already spent by another device,
 * is still holding the same digits and still standing in front of the screen.
 * After that the honest answer is genuinely "no pairing is in progress",
 * because by then nothing about the old window is true any more.
 *
 * Bounded in time on purpose. Presenting a spent credential is free — there is
 * no window left to charge attempts against — so an unbounded memory would be
 * a permanently queryable oracle for "was 123456 ever a code here". Ten
 * minutes and three entries is a small enough surface to state plainly, the
 * answer it gives away is about a credential that is already dead, and the
 * door's own limiter (`browser.ts`) is what stops anybody asking it quickly. */
const SPENT_MEMORY_MS = PAIRING_TTL_MS;
/** Refreshing the QR twice in a row should still explain the first code. Three
 * is enough for that and small enough that the list never needs a real
 * eviction policy. */
const MAX_SPENT_WINDOWS = 3;
/** Bounds the file, and a fleet of 20 phones is already an odd story. */
export const MAX_DEVICES = 20;
/** lastSeen is a UI nicety, not an audit log — don't write on every request. */
const LAST_SEEN_WRITE_MS = 60_000;
/** A browser that clears cookies weekly must not grow devices.json without
 * bound. Oldest-first eviction, so signing in on a fourth browser signs the
 * least recently used one out rather than failing. */
export const MAX_SESSIONS_PER_DEVICE = 3;
/** Rolling idle window. Longer than a fortnight away from a machine is a
 * reasonable point to make somebody scan the QR again.
 *
 * UNCHANGED BY RENEWAL, and that is a decision rather than an oversight.
 * `renewSession` moves the absolute cap because a cap punishes a session for
 * ageing; this bound punishes a session for being *unused*, and renewal has
 * no evidence to offer against it — a renewal only ever happens because a
 * page is open, which is the definition of not idle.
 *
 * Sixty days, and the number is the whole point of the feature.
 *
 * Renewal cannot help this bound and never could: a renewal happens only
 * because a page is open, and a page being open is the definition of not
 * idle. A laptop closed in a bag sends nothing and has no way to say it still
 * wants the session. So the only lever is this constant.
 *
 * At fourteen days the case this was built for still failed. A machine
 * reached from a hotel twice a quarter is a ~45-day gap, so it was signed out
 * every single time — and re-pairing needs the QR from the desktop sitting at
 * home, which is exactly what is absent on the road. Sixty covers that with
 * margin for a skipped trip while staying inside a business quarter, so a
 * device genuinely abandoned still expires.
 *
 * The cost is that a stolen cookie on an untouched device stays valid for
 * sixty days rather than fourteen, and it is close to nothing here. Using one
 * requires already being on the tailnet — there is no public ingress and
 * never will be — and if a stranger is on the tailnet, a fourteen-day cookie
 * is not the control that saves anyone. Meanwhile rotation made theft
 * strictly worse for the thief than the old scheme ever did: every time the
 * real browser returns, the hash rotates and the stolen copy dies. And revoke
 * is instant, killing every session on a device, renewed or not.
 *
 * `RENEW_INTERVAL_MS` is deliberately NOT derived from this — see the note
 * there for why daily renewal is about rotation freshness, not about this
 * window. */
export const SESSION_IDLE_MS = 60 * 24 * 60 * 60 * 1000;
/** How far ahead the absolute cap is set, at sign-in and at every renewal.
 *
 * It is no longer "never extended" — see `SESSION_MAX_LIFETIME_MS` and
 * `renewSession` for what replaced that, and why. */
export const SESSION_ABSOLUTE_MS = 90 * 24 * 60 * 60 * 1000;
/** The wall. The one bound in this file no client can push.
 *
 * The cap used to be simply "90 days from sign-in, never extended", and for a
 * phone opened weekly that is fine: ten seconds of QR once a quarter. For the
 * laptop this feature exists for it is not fine at all. Somebody who reaches
 * their home machine twice a quarter is ALWAYS past the cap when they need
 * it, and re-pairing needs physical access to the desktop — which is exactly
 * what they do not have when they are away from it. A credential that only
 * works when you are standing next to the thing it lets you reach is not a
 * remote credential.
 *
 * So renewal moves `expiresAt`. The question the cap has to keep answering is
 * "how long can a credential chain live", and the answer must not be "as long
 * as anyone keeps asking", because then it is not a cap. Three positions were
 * available:
 *
 *  - Renewal extends nothing. The traveller is stranded. That is the bug.
 *  - Renewal re-anchors freely. A stolen cookie that renews on a timer lives
 *    forever, and the cap is decoration.
 *  - Renewal extends up to a ceiling anchored on the session's `createdAt`,
 *    which renewal never rewrites. That is this.
 *
 * A year. Once a year, at your own desk, you scan a code — and between those
 * scans the credential is rotated on every renewal, so the value sitting in a
 * cookie jar or in devices.json is at most one renewal interval old. That
 * rotation is a stronger property than the old cap ever bought: the 90-day
 * wall did nothing to a thief inside the window, whereas rotation retires the
 * stolen copy the moment the real browser comes back.
 *
 * The ceiling is per SESSION, not per device. Signing in again on the same
 * browser starts a fresh year, because that sign-in required the pairing
 * credential and therefore the desktop. */
export const SESSION_MAX_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
/** How long after a credential became current before `renewSession` derives
 * a successor for it.
 *
 * Measured from the last COMMIT, not from sign-in and not from the last
 * renewal request: the client asks on every load and every unlock, and only a
 * day after the value it holds became current does it get a new one. */
export const SESSION_RENEWAL_DUE_MS = 24 * 60 * 60 * 1000;

/** How long a successor that was handed out but never presented is still
 * accepted. After this it is refused, the current credential it would have
 * replaced carries on, and the next renewal derives a fresh one. */
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a push token lives. The web UI reissues on every open (Plan 3b
 * W1), so this only bounds a phone that has not been opened in a month. */
export const PUSH_TOKEN_TTL_MS = 30 * 24 * 3600_000;

/** A push binding id, and the two scoped token shapes, duplicated from
 * `shared/mobile-push.ts`'s `UUID` and `TOKEN_PATTERNS.detail`/`.respond`
 * rather than imported.
 *
 * `companion/src` is its own build root (`tsconfig.companion.build.json` sets
 * `rootDir: "companion/src"`, and the packaged sidecar ships only what that
 * build produces), so nothing under here may import from outside it — an
 * import from `shared/` compiles under `tsconfig.server.json` (no `rootDir`
 * limit there) but breaks `pnpm build:companion` with TS6059. Kept identical
 * on purpose: `companion/test/devices-push.test.ts` asserts these agree with
 * `shared/mobile-push.ts` byte-for-byte, since that file is what the relay
 * and the harness actually validate against. */
export const PUSH_BINDING = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const PUSH_TOKEN = {
  detail: /^murage_pd_[A-Za-z0-9_-]{43}$/,
  respond: /^murage_pr_[A-Za-z0-9_-]{43}$/,
} as const;

/** How often an unreadable paired-device list is read again on its own.
 *
 * A transient read failure — a locked file, too many open descriptors, a home
 * directory that mounted late — should heal without anyone restarting the
 * app, and a repaired file should be picked up the same way. Reading is the
 * only thing a retry does; nothing is written until a read succeeds. Bounded
 * so unauthenticated traffic cannot turn a broken file into a read per
 * request. */
export const REGISTRY_RETRY_MS = 5_000;

/** Where the paired-device list stands. `problem` is a sentence for the
 * owner's own control page: it names what went wrong, never a path or a raw
 * system message. */
export type RegistryStatus = { available: true } | { available: false; problem: string };

/** Thrown instead of writing while the paired-device list is unreadable. */
export class RegistryUnavailableError extends Error {}

/** Hex digest. Tokens live on disk as one of these and never in the clear. */
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Constant-time compare of two hex digests of the same length. A plain ===
 * on a token hash leaks its prefix through timing; cheap to avoid. */
function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/** Same treatment for a pairing credential, which is compared far more often
 * than it is correct. */
function sameCredential(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Whether a browser session is past either of its two bounds.
 *
 * Both, and they are different bounds: `expiresAt` is the absolute cap, which
 * only an explicit `renewSession` moves and only up to a fixed ceiling, and
 * the idle window rolls forward with use. A session that fails either is
 * gone — including inside `renewSession`, which refuses to renew what is
 * already expired rather than becoming a back door around both. */
function sessionExpired(session: BrowserSession, now: number): boolean {
  return session.expiresAt <= now || now - session.lastSeenAt > SESSION_IDLE_MS;
}

/** Whether an unused successor has aged out. */
function pendingExpired(pending: PendingSuccessor, now: number): boolean {
  return now - pending.issuedAt > PENDING_TTL_MS;
}

/** The cap a session gets when a credential becomes current at `now`.
 * Monotonic without a guard: the previous cap was set the same way at an
 * earlier `now`, and the ceiling term never moves. */
function renewedExpiry(session: BrowserSession, now: number): number {
  return Math.min(now + SESSION_ABSOLUTE_MS, session.createdAt + SESSION_MAX_LIFETIME_MS);
}

const INSTALL_ID = /^[A-Za-z0-9._-]{16,128}$/;

/** An install id we are willing to key a record on, or nothing. Same shape
 * rule as a pairing request id: long enough not to collide by accident, and
 * nothing that needs escaping anywhere it is written. */
export function cleanInstallId(raw: unknown): string | undefined {
  return typeof raw === "string" && INSTALL_ID.test(raw) ? raw : undefined;
}

/** A device as the page may see it. One place, so a new private field cannot
 * leak through one of the three call sites that used to strip by hand. */
function publicDevice(device: DeviceRecord, askRefused = false): PublicDevice {
  const { tokenHash, sessions, installId, sessionGeneration, push, approvalKey, phoneJobs, ask, askGeneration, shareAskOff, ...rest } = device;
  return { ...rest, phoneJobsReady: approvalKey !== undefined, shareAsk: shareAskOff ? "off" : ask && !askRefused ? "on" : "not-set-up" };
}

/** What a renewal hands the door: the value to set as the cookie, and the cap
 * that value will have once it is current (the cookie's Max-Age). */
export interface SessionRenewal {
  value: string;
  session: BrowserSession;
  expiresAt: number;
}

/** The successor a session's current credential leads to, at one generation.
 *
 * An HMAC, so the server can compute it again for a retry without ever
 * storing it. The input names the session (`id`), when it was opened
 * (`createdAt`) and what it currently holds (`hash`) as well as the
 * generation, so no other session, and no later sign-in on this one, can
 * arrive at the same value. */
export function successorValue(
  secret: Buffer,
  session: Pick<BrowserSession, "id" | "createdAt" | "hash">,
  generation: number,
): string {
  const mac = createHmac("sha256", secret)
    .update(`murage-session-successor/1\n${session.id}\n${session.createdAt}\n${session.hash}\n${generation}`)
    .digest("base64url");
  return `murage_browser_${mac}`;
}

/** Device names come from the phone, so they are untrusted display text:
 * clamp the length and drop control characters before they reach a UI. */
export function cleanDeviceName(raw: unknown): string {
  const name = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 60);
  return name || "Companion";
}

/** A timestamp we are willing to render, or a stand-in. `0` and the negatives
 * are as wrong as a missing field and read worse: they date a device to 1970
 * in the UI, where "now" is at least true of when we learned of it. */
const timestamp = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
/** How far ahead of this clock a stored successor's issue time may be and
 * still be believed: clock skew between the process that wrote the file and
 * this one. Any further and `pendingExpired` would keep it alive for longer
 * than `PENDING_TTL_MS`. */
const PENDING_CLOCK_SKEW_MS = 5 * 60_000;

/** A stored generation, read as generously as it can be without inventing
 * one. A count that is merely the wrong type ("5", 5.0001) is still the
 * count; reading it as 0 would let the next successor reuse a generation. */
function storedGeneration(raw: unknown): number {
  const generation = Math.floor(Number(raw));
  // Past MAX_SAFE_INTEGER a double stops counting exactly, so `+ 1` would not
  // move it. That is a hand-edited file, not a real count: malformed, so 0.
  return Number.isSafeInteger(generation) && generation > 0 ? generation : 0;
}

/** A stored successor, or nothing when any part of it is not believable. */
function storedPending(raw: unknown, now: number): PendingSuccessor | undefined {
  const pending = raw as Partial<PendingSuccessor> | null | undefined;
  if (
    pending &&
    typeof pending.hash === "string" &&
    HEX_DIGEST.test(pending.hash) &&
    Number.isSafeInteger(pending.generation) &&
    (pending.generation as number) > 0 &&
    typeof pending.issuedAt === "number" &&
    Number.isFinite(pending.issuedAt) &&
    pending.issuedAt >= 0 &&
    pending.issuedAt <= now + PENDING_CLOCK_SKEW_MS
  ) {
    return { hash: pending.hash, generation: pending.generation as number, issuedAt: pending.issuedAt };
  }
  return undefined;
}

/** A stored push registration, or nothing when any part of it is not
 * believable. An unknown shape here (a field missing, a hash the wrong
 * length, a binding id that doesn't parse) must be dropped rather than
 * crash the load: it decorates a working device, it isn't one. */
function storedPush(raw: unknown): PushCredentials | undefined {
  const p = raw as Partial<PushCredentials> | null | undefined;
  if (
    p &&
    typeof p.bindingId === "string" &&
    PUSH_BINDING.test(p.bindingId) &&
    typeof p.detailHash === "string" &&
    HEX_DIGEST.test(p.detailHash) &&
    typeof p.respondHash === "string" &&
    HEX_DIGEST.test(p.respondHash) &&
    Number.isSafeInteger(p.issuedAt) &&
    Number.isSafeInteger(p.expiresAt)
  ) {
    return {
      bindingId: p.bindingId,
      detailHash: p.detailHash,
      respondHash: p.respondHash,
      issuedAt: p.issuedAt as number,
      expiresAt: p.expiresAt as number,
    };
  }
  return undefined;
}

function storedPhoneJobs(raw: unknown): { tokenHash: string; issuedAt: number } | undefined {
  const p = raw as { tokenHash?: unknown; issuedAt?: unknown } | null | undefined;
  if (p && typeof p.tokenHash === "string" && HEX_DIGEST.test(p.tokenHash) && Number.isSafeInteger(p.issuedAt)) {
    return { tokenHash: p.tokenHash, issuedAt: p.issuedAt as number };
  }
  return undefined;
}

/** A stored ask generation: a whole count, never negative. Anything else reads 0. */
function storedAskGeneration(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

/** Complete a stored record, whatever shape the file had. `lastSeenAt` falls
 * back to `createdAt` rather than to the clock: a device we have never heard
 * from since pairing was last seen when it paired. */
function normalizeDevice(record: Partial<DeviceRecord> & { id: string; tokenHash: string }): DeviceRecord {
  const createdAt = timestamp(record.createdAt, Date.now());
  const device: DeviceRecord = {
    id: record.id,
    tokenHash: record.tokenHash,
    name: cleanDeviceName(record.name),
    createdAt,
    lastSeenAt: timestamp(record.lastSeenAt, createdAt),
    cloudDesktopAccess: record.cloudDesktopAccess === true,
    scriptAccess: record.scriptAccess === true,
    sessionGeneration: storedGeneration(record.sessionGeneration),
  };
  const installId = cleanInstallId(record.installId);
  if (installId) device.installId = installId;
  if (record.demo === true) device.demo = true;
  // Not re-verified: keys rotate and statements expire, and the file is owner
  // authority. A key with no install id or no well-formed attestation is dropped.
  const approvalKey = installId ? cleanApprovalKey((record.approvalKey as ApprovalKey | undefined)?.point) : undefined;
  const attestation = storedAttestation((record.approvalKey as Partial<ApprovalKey> | undefined)?.attestation);
  if (approvalKey && attestation) device.approvalKey = { point: approvalKey, addedAt: timestamp(record.approvalKey?.addedAt, createdAt), attestation };
  const push = storedPush(record.push);
  if (push) device.push = push;
  const phoneJobs = storedPhoneJobs(record.phoneJobs);
  if (phoneJobs) device.phoneJobs = phoneJobs;
  const ask = storedPhoneJobs(record.ask);
  if (ask) device.ask = ask;
  const askGeneration = storedAskGeneration(record.askGeneration);
  if (askGeneration > 0) device.askGeneration = askGeneration;
  if (record.shareAskOff === true) device.shareAskOff = true;
  if (record.removalPending === true) device.removalPending = true;
  const sessions = Array.isArray(record.sessions) ? record.sessions : [];
  // A hand-edited or partly restored file can hold a successor from a later
  // generation than the device says. Never derive at or below one that
  // already exists — including on a row dropped below, or cut by the cap,
  // or whose successor is itself unusable: its generation was still spent.
  for (const s of sessions) {
    const generation = storedGeneration((s as Partial<BrowserSession> | null)?.pending?.generation);
    device.sessionGeneration = Math.max(device.sessionGeneration, generation);
  }
  const now = Date.now();
  const ids = new Set<string>();
  // A session without a hash cannot authenticate and cannot be signed out;
  // it is a row that would sit in the file forever doing nothing. Drop it
  // rather than complete it, which is the opposite call from the device
  // fields above and for the opposite reason: those decorate a working
  // credential, this one *is* the credential.
  const kept = sessions
    .filter((s): s is BrowserSession => typeof (s as BrowserSession)?.hash === "string")
    .map((s) => {
      const sessionCreatedAt = timestamp(s.createdAt, createdAt);
      // A session written before ids existed gets one here. It reaches the
      // file with the first successor derived from it, which is the only
      // moment the id has to be the same after a restart. So does one whose
      // id is not a UUID, or is another session's on this device: two
      // sessions sharing an id would differ only by hash in what their
      // successors are derived from.
      let id = typeof s.id === "string" && UUID.test(s.id) && !ids.has(s.id) ? s.id : randomUUID();
      while (ids.has(id)) id = randomUUID();
      ids.add(id);
      const session: BrowserSession = {
        id,
        hash: s.hash,
        label: cleanDeviceName(s.label),
        createdAt: sessionCreatedAt,
        lastSeenAt: timestamp(s.lastSeenAt, sessionCreatedAt),
        expiresAt: timestamp(s.expiresAt, 0),
        // Committed when created, for a row that predates commits: an old
        // session is due for renewal at once rather than a day after upgrade.
        committedAt: timestamp(s.committedAt, sessionCreatedAt),
      };
      const pending = storedPending(s.pending, now);
      if (pending) session.pending = pending;
      return session;
    })
    .slice(0, MAX_SESSIONS_PER_DEVICE);
  if (kept.length) device.sessions = kept;
  return device;
}

/** The paired fleet: who may reach the harness through the sidecar, and the
 * one short-lived window in which a new phone may join it. Backed by a file,
 * loaded once at construction and written on every change. */
/** What the phone is told when the new device could not be written to disk. */
export const PAIRING_SAVE_FAILED =
  "This computer could not save the pairing, so this device is not signed in. Check that the computer has available disk space, then try again.";

/** Demo pairing: a fixed, reusable code for app-store reviewers.
 *
 * Honoured only on an installation the operator deliberately marked as a demo
 * host: MURAGE_DEMO_HOST=1 AND a `demo-host` marker file in the data
 * directory (owner-only). MURAGE_DEMO_PAIRING_CODE alone, or with the flag but
 * no marker, does nothing at all. */
export const DEMO_HOST_MARKER = "demo-host";
export const DEMO_PAIRING_LOG = "demo-pairings.log";
export const MAX_DEMO_DEVICES = 3;
export const DEMO_IP_ATTEMPTS = 5;
export const DEMO_IP_WINDOW_MS = 10 * 60_000;
/** Global budget of FAILED demo attempts across every address, so rotating
 * source addresses cannot multiply the per-IP allowance. Persisted, so a
 * restart does not reset it. */
export const DEMO_BUDGET_FILE = "demo-budget.json";
export const DEMO_HOUR_FAILURES = 20;
export const DEMO_DAY_FAILURES = 60;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Null when the code is acceptable, otherwise why not. Exactly six digits,
 * and nothing guessable: one repeated digit, a straight run up or down, or a
 * repeated pair/triple (121212, 123123). */
export function demoCodeProblem(code: string): string | null {
  if (!/^[0-9]{6}$/.test(code)) return "must be exactly 6 digits";
  if (/^(\d)\1{5}$/.test(code)) return "is all the same digit";
  const diffs = [...code].slice(1).map((c, i) => Number(c) - Number(code[i]));
  if (diffs.every((d) => d === 1 || d === -9) || diffs.every((d) => d === -1 || d === 9)) return "is a straight run of digits";
  if (/^(\d\d)\1\1$/.test(code) || /^(\d\d\d)\1$/.test(code)) return "is a repeating pattern";
  return null;
}

/** The demo code in force, or null when demo mode is off. Throws when the
 * host is marked as a demo host but the code is unusable, so a bad code stops
 * the companion starting rather than silently weakening pairing. */
function loadDemoCode(): string | null {
  if (process.env.MURAGE_DEMO_HOST !== "1") return null;
  // Demo mode is never available on Windows: file modes and ownership cannot
  // be verified there, so the marker would prove nothing.
  if (process.platform === "win32") return null;
  const marker = join(DATA_DIR, DEMO_HOST_MARKER);
  try {
    // lstat, so a symlink is refused rather than followed to some other file.
    const st = lstatSync(marker);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if ((st.mode & 0o777) !== 0o600) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
  } catch {
    return null;
  }
  const code = process.env.MURAGE_DEMO_PAIRING_CODE;
  if (code === undefined || code === "") return null;
  const problem = demoCodeProblem(code);
  if (problem) throw new Error(`demo pairing refused: MURAGE_DEMO_PAIRING_CODE ${problem}`);
  return code;
}

const DEMO_BUDGET_MAX_BYTES = 64 * 1024;
const DEMO_FUTURE_SKEW_MS = 60_000;

/** The budget file. A missing file is the only empty case; anything
 * unreadable, malformed or oversized is `broken`, which the registry treats as
 * exhausted. Timestamps in the future or older than the day are dropped, so a
 * file of future or ancient times cannot lock demo out indefinitely.
 *
 * Out of scope: a writer running as the same user. That user already owns the
 * companion data directory (devices, tokens and this file), so a valid
 * `{"failures":[]}` written by them resets the budget, and nothing here can
 * stop it. The file defends against damage and mistakes, not that user. */
function loadDemoFailures(): { failures: number[]; broken: string | null } {
  const file = join(DATA_DIR, DEMO_BUDGET_FILE);
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > DEMO_BUDGET_MAX_BYTES) return { failures: [], broken: "is not a regular file or is too large" };
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { failures?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.failures)) return { failures: [], broken: "is not in the expected shape" };
    const now = Date.now();
    const failures = parsed.failures.filter(
      (t): t is number => typeof t === "number" && Number.isFinite(t) && now - t < DAY_MS && t - now <= DEMO_FUTURE_SKEW_MS,
    );
    return { failures, broken: null };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { failures: [], broken: null };
    return { failures: [], broken: "could not be read or parsed" };
  }
}

export class DeviceRegistry {
  private readonly demoCode: string | null;
  private demoAttempts = new Map<string, number[]>();
  /** Timestamps of failed demo attempts within the last day, all addresses. */
  private demoFailures: number[] = [];
  /** Why the budget file cannot be trusted, or null. While set, demo
   * redemption is refused (normal pairing is not). */
  private demoBudgetBroken: string | null = null;
  private demoBudgetUnsaved = false;
  private devices: DeviceRecord[] = [];
  private window: PairingWindow | null = null;
  private spent: SpentWindow[] = [];
  private replay: PairingReplay | null = null;
  private replayExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Results already handed back once as a replay, so the browser door can
   * tell a repeat from a first redemption without a flag in the result. */
  private replayed = new WeakSet<object>();
  private lastSeenWrites = new Map<string, number>();
  /** A process-local name for each session RECORD.
   *
   * Live streams have to be ended when their session ends, and the cookie
   * cannot name the session for that: renewal rotates the hash in place while
   * the session carries on. The record object itself is the identity —
   * `renewSession` mutates it where it sits, and every way a session ends
   * removes that object — so the id is keyed on the object and never written
   * to disk. A restart drops every stream anyway. */
  private sessionIds = new WeakMap<BrowserSession, string>();
  private sessionEndListeners = new Set<(ended: { deviceId: string; sessionId: string }) => void>();
  /** Told once a device record is gone for good, whatever the reason
   * (`deviceRemoved`). The push revocation queue listens, so it can drop the
   * relay binding along with everything else that died with the record. */
  private deviceRemovedListeners = new Set<(deviceId: string) => void>();
  /** Why the file on disk could not be used, or null when it could. */
  private unavailable: string | null = null;
  private lastLoadAttempt = 0;
  /** Highest askGeneration this process has seen per device; a lower value read from disk never replaces it. */
  private readonly askFloor = new Map<string, number>();
  /** Loaded on the first renewal that needs it, not at construction: a
   * registry that never renews anything never needs the file. */
  private secret: Buffer | null = null;

  private readonly statementKeys: Record<string, string>;
  private readonly clock: () => number;

  constructor(o: { statementKeys?: Record<string, string>; now?: () => number } = {}) {
    this.statementKeys = o.statementKeys ?? pinnedStatementKeys();
    this.clock = o.now ?? Date.now;
    this.demoCode = loadDemoCode();
    if (this.demoCode !== null) this.reloadDemoBudget();
    this.load();
  }

  /** Ids of demo devices removed at startup, announced once listeners exist. */
  private purgedDemoIds: string[] = [];
  private purgeAnnounced = false;

  /** Off means off: with demo mode not active, no device flagged demo stays
   * paired. Runs at construction, after the fleet is loaded. */
  private purgeDemoDevices(): void {
    if (this.unavailable) return;
    const demo = this.devices.filter((d) => d.demo === true);
    if (demo.length === 0) return;
    this.devices = this.devices.filter((d) => d.demo !== true);
    const ids = demo.map((d) => d.id);
    if (this.purgeAnnounced) for (const id of ids) this.deviceRemoved(id);
    else this.purgedDemoIds.push(...ids);
    try {
      this.persist();
    } catch (e) {
      console.warn(`companion: could not save the removal of demo devices: ${(e as Error).message}`);
    }
    console.info(`companion: demo mode is off; removed ${demo.length} demo device${demo.length === 1 ? "" : "s"}`);
  }

  /** Tell removal listeners (the push revocation queue) about the demo
   * devices purged at startup. Call once after they are registered. */
  announceStartupPurge(): void {
    this.purgeAnnounced = true;
    const ids = this.purgedDemoIds;
    this.purgedDemoIds = [];
    for (const id of ids) this.deviceRemoved(id);
  }

  /** A label carrying the demo code (even split by spaces or dashes) would
   * publish it through the device list, so it is replaced before it is stored. */
  private demoSafeName(name: string): string {
    if (this.demoCode === null) return name;
    return name.replace(/\D/g, "").includes(this.demoCode) ? "Demo device" : name;
  }

  private reloadDemoBudget(): void {
    const loaded = loadDemoFailures();
    if (loaded.broken && !this.demoBudgetBroken) {
      console.warn(`companion: demo attempt budget file ${loaded.broken}; demo redemption is refused until it is valid`);
    }
    this.demoBudgetBroken = loaded.broken;
    if (!loaded.broken) this.demoFailures = loaded.failures;
  }

  private saveDemoBudget(): boolean {
    try {
      ensureDataDir();
      writeFileAtomic(join(DATA_DIR, DEMO_BUDGET_FILE), JSON.stringify({ failures: this.demoFailures }));
      this.demoBudgetUnsaved = false;
      return true;
    } catch (e) {
      if (!this.demoBudgetUnsaved) console.warn(`companion: could not save the demo attempt budget: ${(e as Error).message}`);
      this.demoBudgetUnsaved = true;
      return false;
    }
  }

  /** True while the global failed-attempt budget has room. Fails closed when
   * the budget state is untrusted or could not be saved. */
  private demoBudgetOpen(): boolean {
    if (this.demoBudgetBroken) this.reloadDemoBudget();
    if (this.demoBudgetBroken) return false;
    if (this.demoBudgetUnsaved && !this.saveDemoBudget()) return false;
    const now = Date.now();
    this.demoFailures = this.demoFailures.filter((t) => now - t < DAY_MS);
    const hour = this.demoFailures.filter((t) => now - t < HOUR_MS).length;
    return hour < DEMO_HOUR_FAILURES && this.demoFailures.length < DEMO_DAY_FAILURES;
  }

  private recordDemoFailure(): void {
    this.demoFailures.push(Date.now());
    this.saveDemoBudget();
    if (!this.demoBudgetOpen()) {
      console.warn("companion: demo pairing budget exhausted; demo redemption is refused until the window passes");
    }
  }

  /** Per-IP budget for demo attempts. True when this attempt is allowed. */
  private demoAttemptAllowed(ip: string): boolean {
    const now = Date.now();
    for (const [key, times] of this.demoAttempts) {
      const live = times.filter((t) => now - t < DEMO_IP_WINDOW_MS);
      if (live.length) this.demoAttempts.set(key, live);
      else this.demoAttempts.delete(key);
    }
    const times = this.demoAttempts.get(ip) ?? [];
    if (times.length >= DEMO_IP_ATTEMPTS) return false;
    times.push(now);
    this.demoAttempts.set(ip, times);
    return true;
  }

  /** One line per demo redemption: time, device label, hashed IP. Never the code. */
  private logDemoRedemption(label: string, ip: string): void {
    const code = this.demoCode ?? "";
    const safeLabel = code ? label.split(code).join("[redacted]") : label;
    const entry = {
      at: new Date().toISOString(),
      device: safeLabel,
      ip: createHash("sha256").update(`murage-demo-ip:${ip}`).digest("hex").slice(0, 16),
    };
    console.info(`companion: demo pairing redeemed ${JSON.stringify(entry)}`);
    try {
      ensureDataDir();
      const file = join(DATA_DIR, DEMO_PAIRING_LOG);
      appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
    } catch (e) {
      console.warn(`companion: could not write the demo pairing log: ${(e as Error).message}`);
    }
  }

  /** Load the paired fleet, normalising as it goes.
   *
   * Only a MISSING file is a first run. Anything else that stops the file being
   * read — a permission error, malformed JSON, a document of the wrong shape —
   * is the registry being unavailable, not empty. Treating it as empty is how
   * the next successful pairing used to write a one-device file over a fleet
   * that was merely unreadable for a moment. While unavailable the original
   * bytes are left exactly where they are and nothing is written.
   *
   * Inside a readable document, only `id` and `tokenHash` decide whether a
   * record is a device at all — without them it can neither be revoked nor
   * authenticate. The rest is display, and a record missing it is not worth
   * discarding a working phone over: what a half-written or hand-edited file
   * used to produce was a UI saying "undefined", last seen "NaN min ago".
   * Defaults are cheaper than either dropping the device or teaching every
   * reader to doubt the type. */
  private load(): boolean {
    this.lastLoadAttempt = Date.now();
    // askGeneration only grows: remember what this process already knew, so a lower value read back from a hand-edited or restored file never wins.
    for (const d of this.devices) if (d.askGeneration) this.askFloor.set(d.id, Math.max(this.askFloor.get(d.id) ?? 0, d.askGeneration));
    let text: string;
    try {
      text = readFileSync(DEVICES_FILE, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.devices = [];
        this.unavailable = null;
        if (this.demoCode === null) this.purgeDemoDevices();
        return true;
      }
      const code = (error as NodeJS.ErrnoException)?.code;
      return this.markUnavailable(
        `the list of paired devices could not be read${code && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.markUnavailable("the list of paired devices is damaged and could not be parsed");
    }
    const listed = parsed && typeof parsed === "object" ? (parsed as { devices?: unknown }).devices : undefined;
    if (Array.isArray(parsed) || !Array.isArray(listed)) {
      return this.markUnavailable("the list of paired devices is not in a shape this version understands");
    }
    this.devices = listed
      .filter(
        (d: unknown): d is Partial<DeviceRecord> & { id: string; tokenHash: string } =>
          typeof (d as DeviceRecord)?.id === "string" &&
          typeof (d as DeviceRecord)?.tokenHash === "string",
      )
      .map(normalizeDevice);
    // The persisted floor decides first, so nothing in memory can lift a revoked token back above it.
    const { state: floor, corrupt } = this.readAskFloor();
    let stripped = false;
    if (corrupt && !this.askFloorCorruptLogged) {
      this.askFloorCorruptLogged = true;
      console.error("companion: the share-and-ask revoke record is unreadable; every phone's share-and-ask access was reset and must be set up again");
    }
    for (const d of this.devices) {
      const disk = d.askGeneration ?? 0;
      const through = floor.through.get(d.id);
      if (floor.off.has(d.id) && !d.shareAskOff) { d.shareAskOff = true; stripped = true; }
      const known = this.askFloor.get(d.id) ?? 0;
      // Fail closed: a corrupt floor, a hash at or below a revoked generation, a switched-off phone, or a file older than what
      // this process already saw (its hash cannot be told from a revoked one) all lose the hash.
      const drop = d.ask && (corrupt || d.shareAskOff || (through !== undefined && disk <= through) || known > disk);
      if (drop) { delete d.ask; stripped = true; }
      let next = disk;
      if (drop) next = Math.max(disk + 1, known, through !== undefined ? through + 1 : 0);
      else {
        if (through !== undefined && disk <= through) next = through + 1;
        if (known > next) next = known;
      }
      if (next !== disk) { d.askGeneration = next; stripped = true; }
      if (next > 0) this.askFloor.set(d.id, Math.max(known, next));
    }
    // The strip is written down before anything is served; if it cannot be, the registry is unavailable rather than serving.
    this.unavailable = null;
    if (stripped || corrupt) {
      try {
        this.persist();
        if (corrupt) this.writeAskFloor(this.rebuiltAskFloor());
      } catch {
        return this.markUnavailable("the share-and-ask reset could not be saved");
      }
    }
    if (this.demoCode === null) this.purgeDemoDevices();
    return true;
  }

  private askFloorCorruptLogged = false;

  /** The persisted ask floor: `{ v: 1, through: { id: n }, off: { id: true } }`. Absent is a first run (empty); present but
   * unreadable or in any other shape (any unexpected entry at all) is `corrupt`. */
  private readAskFloor(): { state: { through: Map<string, number>; off: Set<string> }; corrupt: boolean } {
    const state = { through: new Map<string, number>(), off: new Set<string>() };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(ASK_FLOOR_FILE, "utf8"));
    } catch (error) {
      return { state, corrupt: (error as NodeJS.ErrnoException)?.code !== "ENOENT" };
    }
    const bad = { state: { through: new Map<string, number>(), off: new Set<string>() }, corrupt: true };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad;
    const o = raw as { v?: unknown; through?: unknown; off?: unknown };
    if (Object.keys(o).length !== 3 || o.v !== 1) return bad;
    for (const [field, kind] of [[o.through, "through"], [o.off, "off"]] as const) {
      if (!field || typeof field !== "object" || Array.isArray(field)) return bad;
      for (const [id, value] of Object.entries(field)) {
        if (kind === "through") {
          if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return bad;
          state.through.set(id, value);
        } else {
          if (value !== true) return bad;
          state.off.add(id);
        }
      }
    }
    return { state, corrupt: false };
  }

  private writeAskFloor(state: { through: Map<string, number>; off: Set<string> }): void {
    ensureDataDir();
    writeFileAtomic(ASK_FLOOR_FILE, JSON.stringify({
      v: 1,
      through: Object.fromEntries(state.through),
      off: Object.fromEntries([...state.off].map((id) => [id, true])),
    }));
  }

  /** A corrupt floor rebuilt from the stripped state: every generation below the one now on a device is refused, and a phone
   * that is switched off stays off. The most that is known, nothing lower. */
  private rebuiltAskFloor(): { through: Map<string, number>; off: Set<string> } {
    const through = new Map<string, number>();
    const off = new Set<string>();
    for (const d of this.devices) {
      const g = d.askGeneration ?? 0;
      if (g > 0) through.set(d.id, g - 1);
      if (d.shareAskOff) off.add(d.id);
    }
    return { through, off };
  }

  /** Record that every ask token up to and including `through` is revoked, and optionally the off bit. Monotonic for `through`.
   * Throws, writing nothing, when the file cannot be written or is corrupt (it is never overwritten); the caller changes nothing.
   * Called before devices.json loses the hash. */
  private raiseAskRevokedFloor(deviceId: string, through: number, off?: boolean): void {
    const { state, corrupt } = this.readAskFloor();
    if (corrupt) throw new Error("the share-and-ask revoke record is unreadable; restart the companion to repair it");
    let changed = false;
    if ((state.through.get(deviceId) ?? -1) < through) { state.through.set(deviceId, through); changed = true; }
    if (off === true && !state.off.has(deviceId)) { state.off.add(deviceId); changed = true; }
    if (off === false && state.off.delete(deviceId)) changed = true;
    if (changed) this.writeAskFloor(state);
  }

  private markUnavailable(problem: string): false {
    this.devices = [];
    this.unavailable = problem;
    return false;
  }

  /** Read an unavailable file again, at most once per `REGISTRY_RETRY_MS`.
   * A registry that loaded is never re-read: its in-memory records are the
   * truth, and replacing them would orphan every live session identity. */
  private recover(): void {
    if (this.unavailable && Date.now() - this.lastLoadAttempt >= REGISTRY_RETRY_MS) this.load();
  }

  /** Deliberately read an unavailable file again now — after a repair.
   * True when the registry is available afterwards. */
  reload(): boolean {
    return this.unavailable ? this.load() : true;
  }

  /** Whether the paired-device list could be read, and if not, why. */
  registryStatus(): RegistryStatus {
    this.recover();
    return this.unavailable ? { available: false, problem: this.unavailable } : { available: true };
  }

  /** Write the fleet to disk. Atomic, because a torn file reads as empty and
   * would sign every phone out with no way to tell why.
   *
   * Refused outright while the file could not be read: the in-memory list is
   * then empty for want of evidence, not because the fleet is empty, and
   * writing it would destroy the bytes a repair needs. */
  private persist() {
    if (this.unavailable) throw new RegistryUnavailableError(this.unavailable);
    ensureDataDir();
    writeFileAtomic(DEVICES_FILE, JSON.stringify({ devices: this.devices }, null, 2));
  }

  /** Every paired device, without the hash — this is what the page renders. */
  list(): PublicDevice[] {
    this.recover();
    return this.devices.map((d) => publicDevice(d, this.askRefused(d)));
  }

  /** How many phones are paired, against MAX_DEVICES. */
  count(): number {
    this.recover();
    return this.devices.length;
  }

  /** Every device, least recently seen first. */
  private byLastSeen(): PublicDevice[] {
    return this.list().sort((a, b) => a.lastSeenAt - b.lastSeenAt || a.createdAt - b.createdAt);
  }

  /** What the pairing screen offers to replace: every device, least recently
   * seen first, once the fleet is full. Empty below the cap, because below it
   * nothing has to go for a new device to join. There is no automatic
   * pruning: a record that looks browser-only may still hold a working
   * bearer, so the owner chooses. */
  replaceCandidates(): PublicDevice[] {
    this.recover();
    return this.devices.length >= MAX_DEVICES ? this.byLastSeen() : [];
  }

  /** The live pairing window, or null. Expiry is evaluated on read so a
   * stale window can never be redeemed by a caller that skipped a tick. */
  pairing(): PairingWindow | null {
    if (this.window && this.window.expiresAt <= Date.now()) this.spend("expired");
    return this.window;
  }

  /** Retire the live window, remembering what it was and why it went.
   *
   * Every path that clears `this.window` goes through here, which is what
   * makes "why is this code not working" answerable at all. It deliberately
   * does NOT touch the replay record: `closePairing` is the explicit cancel
   * and clears that separately, and a successful redemption must keep it. */
  private spend(reason: SpentWindow["reason"]): void {
    const window = this.window;
    this.window = null;
    if (!window) return;
    const now = Date.now();
    this.spent = this.spent
      .filter((entry) => entry.forgetAt > now)
      .concat({
        codeHash: sha256(window.code),
        tokenHash: sha256(window.token),
        reason,
        forgetAt: now + SPENT_MEMORY_MS,
      })
      .slice(-MAX_SPENT_WINDOWS);
  }

  /** The remembered fate of a credential that is no longer live, or null. */
  private recallSpent(presented: string): SpentWindow | null {
    const now = Date.now();
    this.spent = this.spent.filter((entry) => entry.forgetAt > now);
    const hash = sha256(presented);
    // Newest first: refreshing the QR twice leaves two "expired" rows and the
    // most recent one is the one the person is most likely holding.
    for (let i = this.spent.length - 1; i >= 0; i--) {
      const entry = this.spent[i];
      if (sameDigest(entry.codeHash, hash) || sameDigest(entry.tokenHash, hash)) return entry;
    }
    return null;
  }

  /** Open a fresh window, replacing any that was already open. The code is
   * from `randomInt`, not `Math.random` — it is a credential, live for
   * `PAIRING_TTL_MS`, and the entropy has to hold for all of it. */
  openPairing(): PairingWindow {
    this.clearReplay();
    // The old window is gone, and somebody may be holding it: a person who
    // pressed Refresh on the desktop while a second person was typing. If it
    // had already run out of time on its own, "expired" is still the honest
    // word for it. But one that was still live when this call replaced it did
    // not expire — it was superseded — and "expired" reads as a lie to
    // someone who was, a moment ago, correctly looking at a valid code.
    // "Replaced" is what actually happened, and matches `redeem`'s recall of
    // it (below) rather than the ordinary expiry path.
    if (this.window) this.spend(this.window.expiresAt <= Date.now() ? "expired" : "replaced");
    // Never the fixed demo code: a normal window holding it would let that
    // redemption skip the demo classification, cap and audit log.
    let windowCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
    while (this.demoCode !== null && windowCode === this.demoCode) windowCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.window = {
      code: windowCode,
      token: `murage_pair_${randomBytes(32).toString("base64url")}`,
      expiresAt: Date.now() + PAIRING_TTL_MS,
      attemptsLeft: MAX_PAIRING_ATTEMPTS,
    };
    return this.window;
  }

  closePairing(expectedToken?: string): boolean {
    if (expectedToken !== undefined && this.pairing()?.token !== expectedToken) return false;
    // Cancelled on the computer reads to whoever is holding the digits
    // exactly as an expiry does: the code was live, it is not any more, and
    // the fix is to open the pairing screen again.
    this.spend("expired");
    this.clearReplay();
    return true;
  }

  /** Erase the only in-memory copy of a successfully issued device token.
   * The timer matters even if nobody ever calls `redeem` again: an expired
   * recovery window must not leave a raw bearer sitting in a long-lived
   * desktop process. */
  /** True for a result `redeem` returned as a replay of an earlier request. */
  wasReplay(result: object): boolean {
    return this.replayed.has(result);
  }

  private clearReplayFor(deviceId: string) {
    if (this.replay?.deviceId === deviceId) this.clearReplay();
  }

  private clearReplay() {
    this.replay = null;
    if (this.replayExpiryTimer) clearTimeout(this.replayExpiryTimer);
    this.replayExpiryTimer = null;
  }

  /** Redeem either pairing credential for a device token.
   *
   * Old clients receive the token exactly once. A client that supplies a
   * request id may repeat that same logical redemption until the pairing
   * window's original expiry, which is just enough to survive losing the
   * response while changing routes. There is no general token-read endpoint.
   *
   * An `installId` (from the phone app, see `cleanInstallId`) that matches a
   * paired record replaces that record: same install, reinstalled, is the
   * same phone. Its sessions end with it. Nothing else about the old record
   * carries over, cloud desktop access included; the owner grants that to a
   * record, not to an install id anyone could claim.
   *
   * `approvalKey` is kept only together with an install id AND a relay
   * statement (`approvalStatement`) that names that install and that exact key
   * and is signed by a pinned relay key (decision 8, SEC-006 P23). Without
   * one the device is still the app, with no key, so it approves low-rated
   * cards only. It is accepted only here: it lands on the new record or
   * nowhere. A replayed request returns the
   * stored result and never reads it. */
  redeem(
    credential: string,
    name: unknown,
    pairRequestId?: unknown,
    installId?: unknown,
    approvalKey?: unknown,
    approvalStatement?: unknown,
    clientIp?: string,
  ): { device: PublicDevice; token: string } | { error: string; reason: RedeemFailure; devices?: Array<{ name: string; lastSeenAt: number }> } {
    const presented = String(credential ?? "");
    const requestId =
      typeof pairRequestId === "string" && /^[A-Za-z0-9._-]{16,128}$/.test(pairRequestId)
        ? pairRequestId
        : null;

    // A route can die after the registry committed the device but before the
    // phone received the response. Retrying the same logical request through
    // another advertised address must return the same device, not burn a
    // second slot or turn a successful pairing into a misleading 401.
    if (this.replay && this.replay.expiresAt <= Date.now()) this.clearReplay();
    if (
      requestId &&
      this.replay &&
      !this.devices.some((d) => d.id === this.replay?.deviceId && d.removalPending) &&
      sameCredential(this.replay.requestId, requestId) &&
      sameDigest(this.replay.credentialHash, sha256(presented)) &&
      this.replay.installId === (cleanInstallId(installId) ?? null)
    ) {
      this.replayed.add(this.replay.result);
      return this.replay.result;
    }

    const window = this.pairing();
    // Demo host: the fixed code is checked first, but never in place of a live
    // window's own credentials (a normal pairing is untouched). Every other
    // attempt here spends the per-IP budget; the live window's wrong-guess
    // lockout below still applies unchanged.
    let demoPairing = false;
    if (this.demoCode !== null) {
      const live = window !== null && (sameCredential(window.code, presented) || sameCredential(window.token, presented));
      if (!live) {
        if (!this.demoAttemptAllowed(clientIp ?? "unknown")) {
          return {
            error: "Too many pairing attempts from this device. Try again in a few minutes.",
            reason: "rate-limited",
          };
        }
        // Global budget: once spent, the demo code is simply not honoured
        // (normal pairing below is untouched) until the window passes.
        if (this.demoBudgetOpen()) {
          demoPairing = sameCredential(this.demoCode, presented);
          if (!demoPairing) this.recordDemoFailure();
        }
        // Budget refused (spent, unsaved or invalid): the demo code is NOT
        // special here. It falls through below and is handled exactly like
        // any wrong guess, with the same response and accounting (it counts
        // against a live normal window). Any distinct answer would be an
        // oracle that lets rotating clients learn the code.
      }
    }
    if (!window && !demoPairing) {
      // Not "no pairing is in progress" for everything, because that sentence
      // is only true of a credential we have never seen. A person retyping a
      // code that expired, or that another device already spent, is holding
      // something we know the fate of, and saying so is the difference
      // between "refresh the code" and "the app is broken".
      const spent = this.recallSpent(presented);
      if (spent?.reason === "used") {
        return {
          error: "That code has already signed a device in. Open Phone settings on your computer for a new one.",
          reason: "used",
        };
      }
      if (spent?.reason === "replaced") {
        return {
          error: "That code was replaced by a newer one on your computer. Scan the code it shows now.",
          reason: "replaced",
        };
      }
      if (spent?.reason === "burned") {
        return {
          error: "That code was cancelled after too many wrong guesses. Start pairing again on your computer.",
          reason: "burned",
        };
      }
      if (spent?.reason === "expired") {
        return {
          error: "That code has expired. Open Phone settings on your computer and show a new one.",
          reason: "expired",
        };
      }
      return {
        error: "No pairing is in progress. Open Phone settings on your computer.",
        reason: "no-pairing",
      };
    }
    this.recover();
    if (!demoPairing && window && !sameCredential(window.code, presented) && !sameCredential(window.token, presented)) {
      // Not every mismatch is a guess. A code that used to be valid — spent
      // by an earlier redemption, or superseded when this window replaced
      // it — is a credential we know the honest fate of, and the person
      // presenting it typed or scanned something real rather than tried
      // their luck. Matching it costs nothing: it is an exact hash match
      // against at most `MAX_SPENT_WINDOWS` remembered digests, so a random
      // guess landing on one by chance is not a realistic path to bypassing
      // the attempt budget below — the credentials carry their own entropy,
      // and this is equality against a specific one of them, not a search.
      // Only these two reasons get the pass: `expired` and `burned` still
      // count as ordinary wrong guesses here, because that live window is a
      // different code than the one now current, ageing or burning tells a
      // guesser nothing new, and the antiguessing budget on THIS window is
      // exactly what still has to hold.
      const spent = this.recallSpent(presented);
      if (spent?.reason === "used") {
        return {
          error: "That code has already signed a device in. Open Phone settings on your computer for a new one.",
          reason: "used",
        };
      }
      if (spent?.reason === "replaced") {
        return {
          error: "That code was replaced by a newer one on your computer. Scan the code it shows now.",
          reason: "replaced",
        };
      }
      window.attemptsLeft -= 1;
      // A burned window is the whole point: without this, six digits is a
      // few seconds of guessing. It stays burned rather than merely paused,
      // and that is the deliberate answer to "is a guessed-at code still
      // safe to accept": five wrong guesses is not a typo pattern, and the
      // cost of being wrong here is a person pressing Refresh, while the cost
      // of being wrong the other way is a stranger inside the fleet.
      if (window.attemptsLeft <= 0) {
        this.spend("burned");
        this.clearReplay();
        return { error: "Too many incorrect codes. Start pairing again on your computer.", reason: "locked-out" };
      }
      return { error: "That pairing code or link is not right. Check it and try again.", reason: "wrong" };
    }
    // After the code, not before. Checked first, a full fleet answers every
    // wrong guess with "too many paired devices" — which tells a guesser
    // something about this machine, and costs them none of their five
    // attempts. The window survives, so removing a phone and retyping the
    // same code still works.
    // Also after the code, for the same reason, and before the window is
    // spent: the person holding the right code can use it again once the list
    // is readable, rather than being sent back to the computer for a new one.
    if (this.unavailable) {
      return {
        error: "This computer could not read its list of paired devices, so pairing is paused. Check Phone settings on your computer.",
        reason: "unavailable",
      };
    }
    const install = cleanInstallId(installId);
    const replaced = install ? this.devices.find((d) => d.installId === install) : undefined;
    if (demoPairing) {
      const demoCount = this.devices.filter((d) => d.demo === true && d !== replaced).length;
      if (demoCount >= MAX_DEMO_DEVICES) {
        return {
          error: "This demo computer already has the most demo devices it allows. Remove one on the computer, then try again.",
          reason: "demo-cap",
        };
      }
    }
    // A reinstall frees its own slot, so a full fleet still takes it back.
    if (this.devices.length - (replaced ? 1 : 0) >= MAX_DEVICES) {
      // Names and when each was last seen, least recent first: enough for the
      // phone to say what is going on. Not ids — replacing one happens on the
      // computer (`replaceCandidates`), never from the phone.
      return {
        error: "This computer already has the most devices it can pair. Replace an old one on your computer, then try again.",
        reason: "full",
        devices: this.byLastSeen().map(({ name, lastSeenAt }) => ({ name, lastSeenAt })),
      };
    }
    // Named before the window is spent: a name that cannot be cleaned throws
    // here, with the code still live for the person holding it.
    const deviceName = this.demoSafeName(cleanDeviceName(name));
    // Consume the window without clearing a possible replay. `closePairing`
    // is the explicit cancel operation and intentionally clears both.
    if (!demoPairing) this.spend("used");

    const token = `murage_${randomBytes(32).toString("base64url")}`;
    const device: DeviceRecord = {
      id: randomUUID(),
      name: deviceName,
      tokenHash: sha256(token),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      cloudDesktopAccess: false,
      scriptAccess: false,
      sessionGeneration: 0,
    };
    if (install) device.installId = install;
    if (demoPairing) device.demo = true;
    const key = install ? cleanApprovalKey(approvalKey) : undefined;
    const attestation = install && key ? verifyApprovalStatement(approvalStatement, { installId: install, point: key }, { keys: this.statementKeys, now: this.clock() }) : null;
    if (key && attestation) device.approvalKey = { point: key, addedAt: device.createdAt, attestation };
    const previous = this.devices;
    this.devices = [...previous.filter((d) => d !== replaced), device];
    // Unlike the lastSeenAt write below, this one must not be swallowed. A
    // device that lives in memory but not on disk is paired until the next
    // restart and then silently is not — the phone keeps a token that stops
    // working for no reason it can show. Roll the registration back (and the
    // replacement with it) and say so, so the user retries now rather than
    // discovering it days later.
    try {
      this.persist();
    } catch (e) {
      this.devices = previous;
      // The details stay in this computer's log: the file system's message
      // names paths on this computer and means nothing on a phone.
      console.warn(`companion: could not save the pairing: ${(e as Error).message}`);
      return { error: PAIRING_SAVE_FAILED, reason: "save-failed" };
    }
    if (replaced) {
      this.lastSeenWrites.delete(replaced.id);
      // Only browser sessions can be live here. A record the browser door
      // paired never let its bearer token out of the sidecar (`browser.ts`
      // discards it), so no device-port stream can be holding it.
      this.clearReplayFor(replaced.id);
      this.sessionsEnded(replaced.id, replaced.sessions ?? []);
      this.deviceRemoved(replaced.id);
    }
    const result = { device: publicDevice(device), token };
    if (demoPairing) this.logDemoRedemption(device.name, clientIp ?? "unknown");
    if (requestId) {
      if (this.replayExpiryTimer) clearTimeout(this.replayExpiryTimer);
      const expiresAt = Math.min(window?.expiresAt ?? Infinity, Date.now() + PAIRING_REPLAY_MS);
      this.replay = {
        requestId,
        deviceId: device.id,
        credentialHash: sha256(presented),
        installId: install ?? null,
        expiresAt,
        result,
      };
      this.replayExpiryTimer = setTimeout(
        () => this.clearReplay(),
        Math.max(0, expiresAt - Date.now()),
      );
      // The recovery window lasts as long as the pairing window does
      // (`PAIRING_TTL_MS`), and none of that is a reason for a deliberately
      // stopped companion process to stay alive.
      this.replayExpiryTimer.unref?.();
    }
    return result;
  }

  /** Resolve a bearer token to its device, or null. */
  authenticate(token: string | undefined): DeviceRecord | null {
    if (!token) return null;
    this.recover();
    const hash = sha256(token);
    const device = this.devices.find((d) => sameDigest(d.tokenHash, hash));
    // A removal is under way: nothing on this device is live until the registry has dropped it or the owner pairs it afresh.
    if (!device || device.removalPending) return null;
    const now = Date.now();
    if (now - (this.lastSeenWrites.get(device.id) ?? 0) > LAST_SEEN_WRITE_MS) {
      device.lastSeenAt = now;
      this.lastSeenWrites.set(device.id, now);
      // lastSeenAt decorates a row in a settings panel. A full disk or a
      // read-only home is a reason for it to be stale, never a reason for an
      // already-valid token to stop authenticating — which is what letting
      // this throw would mean, on every request, for the one user least able
      // to diagnose it.
      try {
        this.persist();
      } catch {
        /* the token is still good; the timestamp can wait */
      }
    }
    return device;
  }

  /** The stable, process-local id of one session record. */
  private sessionId(session: BrowserSession): string {
    let id = this.sessionIds.get(session);
    if (!id) {
      id = randomUUID();
      this.sessionIds.set(session, id);
    }
    return id;
  }

  /** The successor secret. Throws when it cannot be read; callers fail closed. */
  private sessionSecret(): Buffer {
    this.secret ??= loadSessionSecret();
    return this.secret;
  }

  /** Which of a session's two values `hash` is, if either. */
  private match(session: BrowserSession, hash: string): "current" | "pending" | null {
    if (sameDigest(session.hash, hash)) return "current";
    if (session.pending && sameDigest(session.pending.hash, hash)) return "pending";
    return null;
  }

  /** Make the successor current. The old value dies here and nowhere else.
   *
   * False, having changed nothing, when it cannot be written down: the
   * successor stays pending on disk, so whoever presented it is still
   * authorised and the next request commits it. */
  private commit(device: DeviceRecord, session: BrowserSession, now: number): boolean {
    const pending = session.pending;
    if (!pending) return false;
    const previous = {
      hash: session.hash,
      committedAt: session.committedAt,
      lastSeenAt: session.lastSeenAt,
      expiresAt: session.expiresAt,
    };
    const lastSeen = device.lastSeenAt;
    session.hash = pending.hash;
    delete session.pending;
    session.committedAt = now;
    session.lastSeenAt = now;
    device.lastSeenAt = Math.max(device.lastSeenAt, now);
    session.expiresAt = renewedExpiry(session, now);
    try {
      this.persist();
      return true;
    } catch {
      Object.assign(session, previous);
      device.lastSeenAt = lastSeen;
      session.pending = pending;
      return false;
    }
  }

  /** Derive and record a new successor at the next generation.
   *
   * Written down BEFORE it is returned. A successor the file does not know
   * about is one a retry cannot be given again and a restart cannot accept. */
  private derive(device: DeviceRecord, session: BrowserSession, now: number): SessionRenewal | null {
    const generation = device.sessionGeneration + 1;
    // A counter hand-edited past what a double counts exactly would stop
    // moving, and a generation that does not move is one used twice.
    if (!Number.isSafeInteger(generation)) return null;
    let secret: Buffer;
    try {
      secret = this.sessionSecret();
    } catch {
      return null;
    }
    const value = successorValue(secret, session, generation);
    const previous = { generation: device.sessionGeneration, pending: session.pending, lastSeenAt: session.lastSeenAt };
    device.sessionGeneration = generation;
    session.pending = { hash: sha256(value), generation, issuedAt: now };
    session.lastSeenAt = now;
    try {
      this.persist();
    } catch {
      // Rolled back, and that generation is free to be derived again: this
      // value was never sent anywhere, so deriving it again later reuses
      // nothing that ever left the process.
      device.sessionGeneration = previous.generation;
      if (previous.pending) session.pending = previous.pending;
      else delete session.pending;
      session.lastSeenAt = previous.lastSeenAt;
      return null;
    }
    return { value, session, expiresAt: renewedExpiry(session, now) };
  }

  /** Be told when a browser session stops being an authorisation: signed out,
   * evicted by a newer sign-in, found expired, or taken with its device.
   *
   * Called only once the end is real — for sign-out, eviction and revoke that
   * means after the change is on disk. A listener that throws does not stop
   * the others. Returns the unsubscribe. */
  onSessionEnded(listener: (ended: { deviceId: string; sessionId: string }) => void): () => void {
    this.sessionEndListeners.add(listener);
    return () => {
      this.sessionEndListeners.delete(listener);
    };
  }

  private sessionsEnded(deviceId: string, ended: readonly BrowserSession[]): void {
    for (const session of ended) {
      // A session nobody ever asked the id of cannot have a stream filed
      // under it, so there is nothing to tell anyone.
      const sessionId = this.sessionIds.get(session);
      if (!sessionId) continue;
      for (const listener of this.sessionEndListeners) {
        try {
          listener({ deviceId, sessionId });
        } catch {
          /* one listener failing must not keep another session's stream open */
        }
      }
    }
  }

  /** When a live session must next be looked at again, or null when it is no
   * longer an authorisation at all.
   *
   * This is what a long-lived stream asks instead of re-presenting its cookie.
   * It follows the record, so a legitimate renewal moves the answer forward
   * and a deleted or expired record answers null — nothing here revives a row
   * or touches `lastSeenAt`, because a connection that merely stays open is
   * not evidence that anybody is using the session. */
  sessionDeadline(sessionId: string, now = Date.now()): number | null {
    for (const device of this.devices) {
      for (const session of device.sessions ?? []) {
        if (this.sessionIds.get(session) !== sessionId) continue;
        if (sessionExpired(session, now)) return null;
        // `sessionExpired` needs strictly more than the idle window, hence +1.
        return Math.min(session.expiresAt, session.lastSeenAt + SESSION_IDLE_MS + 1);
      }
    }
    return null;
  }

  /** Open a browser session against an already-paired device.
   *
   * Returns the raw cookie value, which is the only time it exists in the
   * clear: the file gets its sha256 and nothing else, exactly as with a
   * device token. The caller sets it as an `HttpOnly` cookie and never
   * echoes it into a response body — a body the page can read is a body an
   * XSS can read.
   *
   * Null when there is no such device. A session cannot outlive the device
   * it hangs off, and that is enforced by where it is stored. */
  openSession(deviceId: string, label: unknown, now = Date.now()): { value: string; session: BrowserSession } | null {
    this.recover();
    const device = this.devices.find((candidate) => candidate.id === deviceId);
    // A removal is under way: no new browser sign-in on this device.
    if (!device || device.removalPending) return null;
    const value = `murage_browser_${randomBytes(32).toString("base64url")}`;
    const session: BrowserSession = {
      id: randomUUID(),
      hash: sha256(value),
      label: cleanDeviceName(label),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + SESSION_ABSOLUTE_MS,
      committedAt: now,
    };
    const live = (device.sessions ?? []).filter((s) => !sessionExpired(s, now));
    // Oldest use first, so the cap evicts the browser nobody has opened in
    // longest rather than refusing the one in front of the person.
    live.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    const previous = device.sessions;
    device.sessions = [...live.slice(-(MAX_SESSIONS_PER_DEVICE - 1)), session];
    try {
      this.persist();
    } catch {
      // Unlike lastSeenAt, this must not be swallowed: a session that lives
      // in memory but not on disk signs the browser out at the next restart
      // for no reason it can show.
      device.sessions = previous;
      return null;
    }
    // Evicted or found expired on the way in: whatever the new list no longer
    // holds has stopped being a sign-in, and its streams go with it.
    const kept = new Set(device.sessions);
    this.sessionsEnded(device.id, (previous ?? []).filter((s) => !kept.has(s)));
    return { value, session };
  }

  /** Resolve a browser cookie to the device that owns it.
   *
   * One lookup, and no separate session store to keep consistent with the
   * device list — which is the whole reason sessions hang off `DeviceRecord`.
   * A revoked device resolves to nothing here by construction.
   *
   * Expiry is evaluated on read, both bounds: the absolute cap, and the
   * rolling idle window. `lastSeenAt` is written at most once an hour, and a
   * failed write must never fail the request. Presenting a live successor
   * commits it (`commit`); presenting one past `PENDING_TTL_MS` is refused and
   * changes nothing. */
  resolveSession(
    value: string | undefined,
    now = Date.now(),
  ): { device: DeviceRecord; session: BrowserSession; sessionId: string } | null {
    if (!value) return null;
    this.recover();
    const hash = sha256(value);
    for (const device of this.devices) {
      if (device.removalPending) continue;
      for (const session of device.sessions ?? []) {
        const which = this.match(session, hash);
        if (!which) continue;
        if (sessionExpired(session, now)) {
          // Take it out on the way past. An expired row that stays is a row
          // that has to be re-judged on every later request.
          device.sessions = device.sessions?.filter((s) => s !== session);
          try {
            this.persist();
          } catch {
            /* it is already refused; the file can catch up */
          }
          // Expiry is a fact about the clock, not about the file, so its
          // streams end whether or not the write above landed.
          this.sessionsEnded(device.id, [session]);
          return null;
        }
        if (which === "pending") {
          // An unused successor past its week is refused, and nothing else
          // changes: the value it would have replaced is still good.
          if (pendingExpired(session.pending!, now)) return null;
          // Commit on first use. A failed write still serves this request —
          // the successor is on disk as pending, which authorises it — and
          // the next request tries the commit again.
          this.commit(device, session, now);
        } else if (now - session.lastSeenAt > LAST_SEEN_WRITE_MS) {
          session.lastSeenAt = now;
          // The device was seen too. Only bearer use stamped it before, so a
          // phone paired through the browser door showed "last seen" as the
          // day it paired, and a replace list sorted by it was wrong.
          device.lastSeenAt = Math.max(device.lastSeenAt, now);
          // No extra write: this rides the session's own once-a-minute one,
          // and tells bearer `authenticate` the device was just written.
          this.lastSeenWrites.set(device.id, now);
          try {
            this.persist();
          } catch {
            /* the session is still good; the timestamp can wait */
          }
        }
        return { device, session, sessionId: this.sessionId(session) };
      }
    }
    return null;
  }

  /** Renewal, made recoverable.
   *
   * A phone loses renewal responses: the app is suspended mid-reply, the
   * network drops. The old design rotated on every call, so a lost reply left
   * the phone holding a value the server had already killed. Now each session
   * holds its `current` value and at most one `pending` successor, derived
   * rather than random (`successorValue`), and:
   *
   *  - presented `current`, with a live `pending`: the same `pending` again.
   *    Every retry gets an identical value, so replies that arrive out of
   *    order cannot disagree. If the secret has changed since, it cannot be
   *    re-derived: null, and that `pending` is kept, not replaced.
   *  - presented `current`, no `pending`, due (`SESSION_RENEWAL_DUE_MS` after
   *    the last commit): a new `pending`, written down first.
   *  - presented `pending`: commit it, and return it so the door can refresh
   *    the cookie's lifetime.
   *  - anything else, including "not due yet": null.
   *
   * `current` stays valid until `pending` is committed. Revocation still wins:
   * both values live inside the device record, so `revoke()` takes both, and
   * `createdAt` is never rewritten, so the ceiling stays a wall.
   *
   * Fails CLOSED, and silently: null means "nothing changed", and the door
   * turns it into a 204, never a sign-out. */
  renewSession(value: string | undefined, now = Date.now()): SessionRenewal | null {
    if (!value) return null;
    const hash = sha256(value);
    for (const device of this.devices) {
      for (const session of device.sessions ?? []) {
        const which = this.match(session, hash);
        if (!which) continue;
        // Not reaped here, deliberately. `resolveSession` owns taking a dead
        // row out; renewal's only job on failure is to change nothing.
        if (sessionExpired(session, now)) return null;
        if (which === "pending") {
          if (pendingExpired(session.pending!, now)) return null;
          return this.commit(device, session, now) ? { value, session, expiresAt: session.expiresAt } : null;
        }
        const pending = session.pending && !pendingExpired(session.pending, now) ? session.pending : undefined;
        if (pending) {
          let resent: string | null = null;
          try {
            resent = successorValue(this.sessionSecret(), session, pending.generation);
          } catch {
            return null;
          }
          if (sameDigest(sha256(resent), pending.hash)) {
            return { value: resent, session, expiresAt: renewedExpiry(session, now) };
          }
          // The secret changed under it (the file was lost and recreated), so
          // that successor cannot be sent again. It is kept, not replaced: a
          // phone whose reply got through holds it and commits it by its hash
          // on its next request. Deriving over it would sign that phone out.
          // Nothing is due until it is committed or ages out, at which point
          // renewal derives from the new secret.
          return null;
        } else if (now - session.committedAt < SESSION_RENEWAL_DUE_MS) {
          return null;
        }
        return this.derive(device, session, now);
      }
    }
    return null;
  }

  /** Sign one browser out. Other browsers on the same device survive, which
   * is the difference between this and `revoke`. */
  closeSession(value: string | undefined, now = Date.now()): boolean {
    if (!value) return false;
    this.recover();
    const hash = sha256(value);
    // A successor past its week is no longer a sign-in, so it cannot be a
    // sign-out either.
    const matches = (s: BrowserSession) => {
      const which = this.match(s, hash);
      return which === "current" || (which === "pending" && !pendingExpired(s.pending!, now));
    };
    for (const device of this.devices) {
      const before = device.sessions?.length ?? 0;
      if (!before) continue;
      const previous = device.sessions!;
      // Either value signs the browser out: a cookie jar holding the
      // successor is the same browser as one still holding `current`.
      const kept = previous.filter((s) => !matches(s));
      if (kept.length === before) continue;
      const ended = previous.filter((s) => !kept.includes(s));
      device.sessions = kept.length ? kept : undefined;
      try {
        this.persist();
      } catch (error) {
        // A sign-out is not done while the file still authorises the cookie.
        // Put the row back so memory and disk agree, keep its streams open,
        // and let the caller say it failed rather than that it worked.
        device.sessions = previous;
        throw error;
      }
      this.clearReplayFor(device.id);
      this.sessionsEnded(device.id, ended);
      return true;
    }
    return false;
  }

  /** Take a phone's access away. False when there was no such device — a
   * revoke that quietly matched nothing would read as success on the page.
   *
   * Throws, having changed nothing, when the removal cannot be written down:
   * a device that is gone from memory but still in the file would be revoked
   * until the next restart and then quietly paired again. */
  revoke(id: string): boolean {
    this.recover();
    const removed = this.devices.find((d) => d.id === id);
    if (!removed) return false;
    const previous = this.devices;
    const lastSeenWrite = this.lastSeenWrites.get(id);
    this.devices = previous.filter((d) => d !== removed);
    this.lastSeenWrites.delete(id);
    try {
      this.persist();
    } catch (error) {
      this.devices = previous;
      if (lastSeenWrite !== undefined) this.lastSeenWrites.set(id, lastSeenWrite);
      throw error;
    }
    this.clearReplayFor(id);
    this.sessionsEnded(id, removed.sessions ?? []);
    this.deviceRemoved(id);
    return true;
  }

  /** Record that this phone's removal has started, in one write, before any harness step. False for an unknown device; throws, having
   * changed nothing, when the write fails. Idempotent. The flag leaves only with the record, in `revoke`. */
  markRemovalPending(id: string): boolean {
    this.recover();
    const device = this.devices.find((d) => d.id === id);
    if (!device) return false;
    if (device.removalPending) return true;
    device.removalPending = true;
    try {
      this.persist();
    } catch (error) {
      delete device.removalPending;
      throw error;
    }
    return true;
  }

  /** "Sign out this phone", asked by the phone. Revokes the DEVICE the
   * presented session belongs to — every session on it, its bearer and its
   * push binding — because a phone that signs out and leaves
   * its record behind is a record that still counts toward the cap and still
   * shows as paired on the computer.
   *
   * A pending successor resolves like any other request would, which commits
   * it on the way past; the revoke then takes the row either way, so which
   * value the cookie jar held changes nothing about the outcome.
   *
   * The id of the revoked device, or null when the value is not a live
   * session. Throws, having changed nothing, when the removal cannot be
   * written down, same as `revoke`. */
  signOutDevice(value: string | undefined): string | null {
    const resolved = this.resolveSession(value);
    if (!resolved) return null;
    return this.revoke(resolved.device.id) ? resolved.device.id : null;
  }

  /** Be told when a device record is gone for good: revoked from the
   * computer, signed out from the phone, or replaced by a re-pair of the
   * same install. The push revocation queue listens, so the harness drops
   * the relay binding along with the rest of the record (spec §3.5). Returns
   * the unsubscribe. */
  onDeviceRemoved(listener: (deviceId: string) => void): () => void {
    this.deviceRemovedListeners.add(listener);
    return () => {
      this.deviceRemovedListeners.delete(listener);
    };
  }

  private deviceRemoved(deviceId: string): void {
    for (const listener of this.deviceRemovedListeners) {
      try {
        listener(deviceId);
      } catch {
        /* one listener throwing must not keep a revoke from finishing */
      }
    }
  }

  /** Mint this device's detail and respond tokens, replacing any it already
   * had — a fresh pair kills the old one outright, same as re-pairing an
   * install replaces its device record. Digests only ever reach disk.
   *
   * Null for an unknown device or a binding id that doesn't parse. Throws,
   * having changed nothing, when the write fails: the caller must not hand
   * out tokens the file never learned about. */
  issuePushTokens(
    deviceId: string,
    bindingId: string,
    now = Date.now(),
  ): { detail: string; respond: string; expiresAt: number } | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device || device.removalPending || !PUSH_BINDING.test(bindingId)) return null;
    const detail = `murage_pd_${randomBytes(32).toString("base64url")}`;
    const respond = `murage_pr_${randomBytes(32).toString("base64url")}`;
    const previous = device.push;
    const expiresAt = now + PUSH_TOKEN_TTL_MS;
    device.push = { bindingId, detailHash: sha256(detail), respondHash: sha256(respond), issuedAt: now, expiresAt };
    try {
      this.persist();
    } catch (error) {
      if (previous) device.push = previous;
      else delete device.push;
      throw error;
    }
    return { detail, respond, expiresAt };
  }

  /** The binding a device's push tokens were issued for, or null when it has
   * none. */
  pushBinding(deviceId: string): string | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    return device && !device.removalPending ? (device.push?.bindingId ?? null) : null;
  }

  /** What the doors tell the harness about a device answering a card. */
  approvalIdentity(deviceId: string): { id: string; cls: "app" | "browser"; key?: string } | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device || device.removalPending) return null;
    return { id: device.id, cls: device.installId ? "app" : "browser", ...(device.approvalKey ? { key: device.approvalKey.point } : {}) };
  }

  /** Resolve a push token to the device and binding it authenticates, scoped
   * to `scope` — a detail token never satisfies a respond check and back.
   * Null for a malformed token, an unknown one, or one past its
   * `PUSH_TOKEN_TTL_MS`. */
  authenticatePush(
    token: string | undefined,
    scope: "detail" | "respond",
    now = Date.now(),
  ): { deviceId: string; bindingId: string; demo?: true } | null {
    if (!token || !PUSH_TOKEN[scope].test(token)) return null;
    this.recover();
    const hash = sha256(token);
    const device = this.devices.find(
      (d) => d.push && sameDigest(scope === "detail" ? d.push.detailHash : d.push.respondHash, hash),
    );
    // A pending removal can outlast the harness for a long while: the notification code and its answers stay shut meanwhile.
    if (!device?.push || device.removalPending || device.push.expiresAt <= now) return null;
    return { deviceId: device.id, bindingId: device.push.bindingId, ...(device.demo ? { demo: true as const } : {}) };
  }

  /** Find the one app-class device whose approval key hashes to `keyId`.
   * "many" (two devices on one key) writes one line with device ids only. */
  deviceByApprovalKeyId(keyId: string): { ok: true; deviceId: string; point: string; demo?: true } | { ok: false; reason: "none" | "many" | "browser" } {
    this.recover();
    const hits = this.devices.filter((d) => !d.removalPending && d.approvalKey && approvalKeyId(d.approvalKey.point) === keyId);
    if (hits.length === 0) return { ok: false, reason: "none" };
    if (hits.length > 1) {
      console.warn(`companion: phone jobs key matches more than one device ${JSON.stringify(hits.map((d) => d.id))}`);
      return { ok: false, reason: "many" };
    }
    const device = hits[0];
    if (!device.installId || !device.approvalKey) return { ok: false, reason: "browser" };
    return { ok: true, deviceId: device.id, point: device.approvalKey.point, ...(device.demo === true ? { demo: true as const } : {}) };
  }

  /** Mint this device's phone-jobs token, replacing any it had. Digest only
   * reaches disk. Null for an unknown device; throws, having changed nothing,
   * when the write fails. */
  issuePhoneJobsToken(deviceId: string, now = Date.now()): string | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device || device.removalPending) return null;
    const token = `murage_pj_${randomBytes(32).toString("base64url")}`;
    const previous = device.phoneJobs;
    device.phoneJobs = { tokenHash: sha256(token), issuedAt: now };
    try {
      this.persist();
    } catch (error) {
      if (previous) device.phoneJobs = previous;
      else delete device.phoneJobs;
      throw error;
    }
    return token;
  }

  authenticatePhoneJobs(token: string | undefined): { deviceId: string; demo?: true } | null {
    if (!token || !PHONE_TOKEN.test(token)) return null;
    this.recover();
    const hash = sha256(token);
    const device = this.devices.find((d) => d.phoneJobs && sameDigest(d.phoneJobs.tokenHash, hash));
    return device && !device.removalPending ? { deviceId: device.id, ...(device.demo === true ? { demo: true as const } : {}) } : null;
  }

  /** Mint this device's share-and-ask token ("murage_pa_" + 43), replacing any it had, and spend one generation. Digest only reaches
   * disk. Null for an unknown device or one the owner switched off; throws, having changed nothing, when the write fails. */
  issuePhoneAskToken(deviceId: string, now = Date.now()): { token: string; generation: number } | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device || device.shareAskOff || device.removalPending) return null;
    const token = `murage_pa_${randomBytes(32).toString("base64url")}`;
    const previous = device.ask;
    const previousGeneration = device.askGeneration;
    const generation = (device.askGeneration ?? 0) + 1;
    device.ask = { tokenHash: sha256(token), issuedAt: now };
    device.askGeneration = generation;
    try {
      this.persist();
    } catch (error) {
      if (previous) device.ask = previous;
      else delete device.ask;
      if (previousGeneration) device.askGeneration = previousGeneration;
      else delete device.askGeneration;
      throw error;
    }
    this.askFloor.set(deviceId, Math.max(this.askFloor.get(deviceId) ?? 0, generation));
    return { token, generation };
  }

  authenticatePhoneAsk(token: string | undefined): { deviceId: string; generation: number; demo?: true } | null {
    if (!token || !PHONE_ASK_TOKEN.test(token)) return null;
    this.recover();
    const hash = sha256(token);
    const device = this.devices.find((d) => d.ask && sameDigest(d.ask.tokenHash, hash));
    // A demo pairing is named, so the door forwards its share or ask without the owner's paired-profile proof (phone-door.ts phoneAskHeaders).
    return device && !device.removalPending && !this.askRefused(device) ? { deviceId: device.id, generation: device.askGeneration ?? 0, ...(device.demo === true ? { demo: true as const } : {}) } : null;
  }

  /** True when this process already knows a newer generation than the device record holds: the floor was raised but the record could not be
   * saved, so its ask token is refused now, the same answer a restart gives (load drops a hash older than what was seen). */
  private askRefused(device: DeviceRecord): boolean {
    return (this.askFloor.get(device.id) ?? 0) > (device.askGeneration ?? 0);
  }

  /** Drop the device's ask token only (no generation spent): the door's own undo of a mint the harness did not accept. With
   * `onlyToken`, only while the device still holds that exact token. */
  clearPhoneAskToken(deviceId: string, onlyToken?: string): boolean {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device?.ask) return false;
    if (onlyToken !== undefined && !sameDigest(device.ask.tokenHash, sha256(onlyToken))) return false;
    const previous = device.ask;
    delete device.ask;
    try {
      this.persist();
    } catch (error) {
      device.ask = previous;
      throw error;
    }
    return true;
  }

  /** Revoke share and ask for this device in one registry write: the generation moves on and the hash goes. Returns the generation
   * the revoked token carried (the harness refuses everything up to it). Null for an unknown device; throws, having changed nothing. */
  revokePhoneAsk(deviceId: string): { through: number } | null {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device) return null;
    const through = device.askGeneration ?? 0;
    const previous = device.ask;
    if (this.unavailable) throw new RegistryUnavailableError(this.unavailable);
    this.raiseAskRevokedFloor(deviceId, through);
    device.askGeneration = through + 1;
    delete device.ask;
    try {
      this.persist();
    } catch (error) {
      if (previous) device.ask = previous;
      if (through) device.askGeneration = through;
      else delete device.askGeneration;
      // The floor file was already raised and never goes down. Fail closed: refuse the token in memory now, as a restart would.
      this.askFloor.set(deviceId, Math.max(this.askFloor.get(deviceId) ?? 0, through + 1));
      throw error;
    }
    this.askFloor.set(deviceId, Math.max(this.askFloor.get(deviceId) ?? 0, through + 1));
    return { through };
  }

  /** Per-device share-and-ask switch. Off also revokes (one write); on only clears the flag. False for an unknown device. */
  setShareAskAllowed(deviceId: string, allowed: boolean): boolean {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device) return false;
    if (allowed) {
      if (!device.shareAskOff) return true;
      // The off bit in the floor file is cleared only after devices.json is saved. A failed save leaves it set.
      if (this.readAskFloor().corrupt) throw new Error("the share-and-ask revoke record is unreadable; restart the companion to repair it");
      delete device.shareAskOff;
      try {
        this.persist();
      } catch (error) {
        device.shareAskOff = true;
        throw error;
      }
      try {
        this.raiseAskRevokedFloor(deviceId, -1, false);
      } catch (error) {
        device.shareAskOff = true;
        try { this.persist(); } catch { /* the floor bit is still set, so minting stays refused */ }
        throw error;
      }
      return true;
    }
    const through = device.askGeneration ?? 0;
    const previous = { ask: device.ask, off: device.shareAskOff };
    if (this.unavailable) throw new RegistryUnavailableError(this.unavailable);
    this.raiseAskRevokedFloor(deviceId, through, true);
    device.shareAskOff = true;
    device.askGeneration = through + 1;
    delete device.ask;
    try {
      this.persist();
    } catch (error) {
      if (previous.ask) device.ask = previous.ask;
      if (through) device.askGeneration = through;
      else delete device.askGeneration;
      // The floor file now holds the revoke and the off bit and never goes down. Fail closed: refuse the token and keep the phone off in
      // memory now, as a restart would; the caller still sees the error because the device record did not change.
      device.shareAskOff = true;
      this.askFloor.set(deviceId, Math.max(this.askFloor.get(deviceId) ?? 0, through + 1));
      throw error;
    }
    this.askFloor.set(deviceId, Math.max(this.askFloor.get(deviceId) ?? 0, through + 1));
    return true;
  }

  /** True when the device holds a phone-jobs token (plan S5: only such a device has a harness job map). */
  hasPhoneJobsToken(deviceId: string): boolean {
    this.recover();
    return this.devices.find((d) => d.id === deviceId)?.phoneJobs !== undefined;
  }

  /** Drop the device's phone-jobs token. True when one was removed. With `onlyToken`, drop it only while the device still holds
   * that exact token (its hash matches): a newer mint's token is never cleared by an older request's failure. */
  clearPhoneJobsToken(deviceId: string, onlyToken?: string): boolean {
    this.recover();
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device?.phoneJobs) return false;
    if (onlyToken !== undefined && !sameDigest(device.phoneJobs.tokenHash, sha256(onlyToken))) return false;
    const previous = device.phoneJobs;
    delete device.phoneJobs;
    try {
      this.persist();
    } catch (error) {
      device.phoneJobs = previous;
      throw error;
    }
    return true;
  }

  /** Allow or stop this device's browser sessions making script access
   * grants (S1b R2). Per device, like cloud desktop access. */
  setScriptAccess(id: string, allowed: boolean): boolean {
    this.recover();
    const device = this.devices.find((candidate) => candidate.id === id);
    if (!device) return false;
    const previous = device.scriptAccess;
    device.scriptAccess = allowed;
    try {
      this.persist();
    } catch (error) {
      device.scriptAccess = previous;
      throw error;
    }
    return true;
  }

  /** Grant or remove the one capability that crosses from companion actions
   * into full desktop control. This is per device so a watch-only phone does
   * not inherit a different phone's permission. */
  setCloudDesktopAccess(id: string, allowed: boolean): boolean {
    this.recover();
    const device = this.devices.find((candidate) => candidate.id === id);
    if (!device) return false;
    const previous = device.cloudDesktopAccess;
    device.cloudDesktopAccess = allowed;
    try {
      this.persist();
    } catch (error) {
      device.cloudDesktopAccess = previous;
      throw error;
    }
    return true;
  }
}

/**
 * Pull the bearer token out of an Authorization header.
 *
 * The scheme is matched case-insensitively because RFC 7235 §2.1 says it is:
 * a client sending `bearer <token>` is within its rights. This used to
 * require the exact casing while the proxy had a second, laxer parser of its
 * own — so which of the two a request happened to meet decided whether it
 * authenticated, and a phone got a 401 it could not explain. One function,
 * used everywhere a token is read. A header with nothing after the scheme is
 * `undefined` rather than the empty string, so no caller has to decide
 * whether "" counts as a credential.
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() || undefined : undefined;
}
