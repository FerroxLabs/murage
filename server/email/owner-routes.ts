// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner's bot email routes (BOT-EMAIL-MURAGE-109 2.0, 2.4 to 2.6, 3.3, 3.5, section 6): `/api/email/*`, answered on the server only. Every
// Flux call made here uses the email:owner token, which never reaches an engine. Who may call:
//   - a request carrying a bot or engine credential (an internal turn capability) never reaches a route (F18): 403 before anything else;
//   - otherwise only the owner's own surfaces: the desktop app, or the paired phone; a phone change carries a fresh device proof over the
//     exact act (emailOwnerActionCard), and the account switch is desktop only.
// Dark launch: until the capability probe says enabled: true, every route answers one not-available refusal and nothing else (the status
// route adds the section 8 Flux line only for an install that once had email on and has lost its Flux key).
// EMAIL-CAPS-CACHE-1011: the status route answers from the last definitive answer and never waits for #31 (?refresh=1 starts the read in
// the background; the app reads again on the emailStatus socket frame). With a key saved and no definitive answer yet it answers
// "Checking" (200), never off.
import { RESTORE_FINISHING_LINE } from "./restore-job.ts";
import type { BindingRow } from "./email-store.ts";
import { RemovalRefused } from "./binding-service.ts";
import { isGateRefusal } from "./removal-gate.ts";
import { LIVE_BINDING_STATES, OPEN_SEND_STATES, TERMINAL_SEND_STATES, type SendState } from "./email-store.ts";
import type { EmailRuntime } from "./runtime.ts";
import { emailRef } from "./canonical.ts";
import { releasedFor } from "./send-service.ts";
import { filteredReason, isFilteredMail } from "./inbound.ts";
import { addrSpec } from "./tools.ts";
import { botScope, buildRows, otherScope, OwnerTokens, parkScope, tokensFor, type ParkPort } from "./owner-view.ts";
import {
  activityLine, bindingFailureLine, EMAIL_OWNER_COPY, EMAIL_POLICY_COPY, EMAIL_SETUP_COPY, emailOwnerActionCard, emailOwnerActionRequestId, EMAIL_OWNER_PROOF_THREAD, headerChip,
  ownerRouteLine, EMAIL_STATUS_COPY, type EmailBotView, type EmailCheckingView, type EmailOwnerAction, type EmailStatusView, type EmailTrustEntry,
} from "../../shared/email-copy.ts";

export type OwnerRouteAnswer = { status: number; body: Record<string, unknown> };
export interface OwnerRouteRequest {
  method: string; path: string; query: URLSearchParams; body: unknown;
  /** desktop = the desktop app; phone = the paired phone acting as the owner; null = neither (a script, a browser tab, a bot's shell). */
  surface: "desktop" | "phone" | null;
  /** The request carried a bot or engine credential (an internal capability). */
  botCredential: boolean;
}
export interface OwnerRouteDeps {
  runtime: Pick<EmailRuntime, "enabled" | "services" | "probe" | "client" | "everEnabled"> & { secrets?: Pick<EmailRuntime["secrets"], "owner"> & Partial<Pick<EmailRuntime["secrets"], "available" | "unavailable">> }
    & Partial<Pick<EmailRuntime, "keyRejected" | "ownerKeyLine" | "botKeyLine" | "mailboxes" | "emailLive" | "startTick">>;
  bot: (botId: string) => { id: string; name: string; threadId: string; installedPackage?: { emailIntent?: "was-on" } } | undefined;
  fluxKeyPresent: () => boolean;
  /** Phone acts: the fresh device proof over this card; null = go on. */
  freshProof: (threadId: string, requestId: string, card: { tool: string; title: string; subtitle: string }, body: Record<string, unknown>) => Promise<OwnerRouteAnswer | null>;
  now?: () => number;
  /** Restore park (Batch A wires the real one): the park table, Keep and Remove. Absent: there are no parks. */
  parks?: ParkPort;
  /** The restore check row (an unconfirmed inventory after a restore); wired by the restore-job batch. */
  restoreCheck?: () => boolean;
  /** The owner confirmed the inventory: removes the durable check (RestoreJobStore.confirmCheck). */
  confirmRestoreCheck?: () => boolean;
  /** True while a restore job is open (armed, captured, swapped): every owner decision is refused restore_finishing. */
  restoreWindow?: () => boolean;
}
/** One token key per email runtime (per process): a restart expires every outstanding token. */
const tokensOf = (deps: OwnerRouteDeps): OwnerTokens => tokensFor(deps.runtime);
const clock = (deps: OwnerRouteDeps): number => (deps.now ?? Date.now)();

export const EMAIL_OWNER_PREFIX = "/api/email/";
const ACTIONS: Record<string, EmailOwnerAction> = {
  setup: "setup", retry: "retry", pause: "pause", resume: "resume", remove: "remove", keep: "keep", reconnect: "reconnect", policy: "policy", "daily-cap": "daily_cap",
  "trusted-add": "trust_add", "trusted-remove": "trust_remove", "blocked-add": "block_add", "blocked-remove": "block_remove",
};
const USERNAME = /^[a-z0-9][a-z0-9.-]{1,63}$/i;
const ADDRESS = /^[^\s@<>(),;:"[\]\\]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,63}$/i;
const DOMAIN = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*\.[a-z]{2,63}$/i;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const ALL_STATES: SendState[] = [...OPEN_SEND_STATES, ...TERMINAL_SEND_STATES];

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): OwnerRouteAnswer => ({ status, body: { error, ...extra } });
const refusedTransport = () => refuse(409, EMAIL_OWNER_COPY.actionFailed, { code: "transport_conflict" });
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const exactAddress = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text.length <= 254 && ADDRESS.test(text) ? text : null;
};
const blockEntry = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return exactAddress(text) ?? (text.length <= 253 && DOMAIN.test(text) ? text : null);
};

/** Null when the path is not an email owner route; otherwise its answer. Never throws. */
export async function emailOwnerRoute(deps: OwnerRouteDeps, request: OwnerRouteRequest): Promise<OwnerRouteAnswer | null> {
  if (!request.path.startsWith(EMAIL_OWNER_PREFIX)) return null;
  // F18: a bot or engine credential never reaches an owner route, on or off
  if (request.botCredential || request.surface === null) return refuse(403, EMAIL_OWNER_COPY.ownerOnly);
  try {
    const status = request.path === "/api/email/status" && request.method === "GET";
    const boxes = deps.runtime.mailboxes;
    const write = request.path.match(/^\/api\/email\/bots\/([\w-]{1,160})\/mailbox\/(connect|password|read|disconnect)$/);
    if (boxes && write && request.method === "POST") {
      if (request.surface !== "desktop") return refuse(403, EMAIL_OWNER_COPY.computerOnly);
      if (deps.restoreWindow?.()) return refuse(409, RESTORE_FINISHING_LINE, { code: "restore_finishing" });
      if (!deps.bot(write[1]!)) return refuse(404, "No such bot.");
      const result = await boxes.change(write[1]!, write[2]!, record(request.body));
      if (result.status === 200 && write[2] === "connect") deps.runtime.startTick?.();
      return result;
    }
    const botPath = request.path.match(/^\/api\/email\/bots\/([\w-]{1,160})(\/setup|\/mailbox)?$/);
    const pathBot = boxes && botPath ? deps.bot(botPath[1]!) : undefined;
    if (boxes && botPath && pathBot) {
      const mailbox = boxes.get(botPath[1]!);
      // The mailbox settings card reads this with Flux on or off: the connected mailbox, or null to offer Connect.
      if (botPath[2] === "/mailbox" && request.method === "GET") return { status: 200, body: { mailbox: mailbox ?? null } };
      if (mailbox && !botPath[2] && request.method === "GET") return { status: 200, body: boxes.panel(pathBot.id, pathBot.name)! };
      if (mailbox && botPath[2] === "/setup" && request.method === "POST") return refusedTransport();
    }
    if (status && boxes && deps.runtime.emailLive?.() && boxes.exists()) {
      const flux = deps.runtime.enabled() ? await enabledRoute(deps, request) : { status: 200, body: { enabled: false } };
      return { status: flux.status, body: { ...flux.body, mailboxes: boxes.list() } };
    }
    if (status && request.query.get("refresh") === "1" && deps.fluxKeyPresent()) void deps.runtime.probe.refresh().catch(() => undefined);
    // rule 4: a saved key with no definitive answer yet is Checking, never off
    if (status && deps.fluxKeyPresent() && !deps.runtime.enabled() && deps.runtime.probe.checking()) {
      // Checking always has a read on its way (a key saved after boot has had none), and after a read with no definitive answer it says so
      deps.runtime.probe.ensureRead();
      const checking: EmailCheckingView = { enabled: false, checking: true, accountRef: deps.runtime.probe.accountRef(), ...(deps.runtime.probe.stale() ? { note: EMAIL_STATUS_COPY.checkingNote } : {}) };
      return { status: 200, body: checking as unknown as Record<string, unknown> };
    }
    if (!deps.runtime.enabled()) {
      // section 8: the Flux line only for an install that had email on and has lost its key; never for one that never had it (dark wins)
      const fluxOff = request.path === "/api/email/status" && !deps.fluxKeyPresent() && deps.runtime.everEnabled();
      // 1.0.11: what Flux said about the saved key, never a hidden card. 401: the key stopped working (Sign in with Flux again); 403
      // email_scope_required: a valid key without email scope (Sign in with Flux mints the email:owner key); a 200 with eligible: false or
      // a 403 account state: its own line. A transient answer (429, 5xx) adds nothing.
      const gate = request.path === "/api/email/status" && deps.fluxKeyPresent() ? deps.runtime.probe.accountGate() : null;
      const extra = fluxOff ? { fluxOff: EMAIL_SETUP_COPY.fluxOff }
        : gate?.kind === "dead_key" ? { fluxRefused: gate.line }
          : gate?.kind === "sign_in" ? { fluxSignIn: gate.line }
            : gate ? { fluxLine: gate.line } : {};
      return refuse(404, EMAIL_OWNER_COPY.notAvailable, extra);
    }
    return await enabledRoute(deps, request);
  } catch {
    return refuse(500, EMAIL_OWNER_COPY.actionFailed);
  }
}

async function enabledRoute(deps: OwnerRouteDeps, request: OwnerRouteRequest): Promise<OwnerRouteAnswer> {
  const services = deps.runtime.services();
  if (!services) return refuse(404, EMAIL_OWNER_COPY.notAvailable);
  const { method, path } = request;
  if (method !== "GET" && deps.restoreWindow?.()) return refuse(409, RESTORE_FINISHING_LINE, { code: "restore_finishing" });
  if (path === "/api/email/status" && method === "GET") return { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> };
  const other = path.match(/^\/api\/email\/other-setups\/([\w-]{1,160})\/remove$/);
  if (other && method === "POST") return removeOtherSetup(deps, request, other[1]!);
  const parkedRoute = path.match(/^\/api\/email\/parked\/([\w-]{1,160})\/(keep|remove)$/);
  if (parkedRoute && method === "POST") return parkedAct(deps, request, parkedRoute[1]!, parkedRoute[2] as "keep" | "remove");
  if (path === "/api/email/restore/confirm-inventory" && method === "POST") return confirmInventory(deps, request);
  const tryAgain = path.match(/^\/api\/email\/bots\/([\w-]{1,160})\/try-again$/);
  if (tryAgain && method === "POST") return tryAgainNow(deps, request, tryAgain[1]!);
  if (path === "/api/email/account" && method === "POST") return account(deps, request);
  const read = path.match(/^\/api\/email\/bots\/([\w-]{1,160})$/);
  if (read && method === "GET") {
    const bot = deps.bot(read[1]!);
    if (!bot) return refuse(404, "No such bot.");
    return { status: 200, body: await botView(deps, bot) as unknown as Record<string, unknown> };
  }
  const act = path.match(/^\/api\/email\/bots\/([\w-]{1,160})\/([a-z-]+)$/);
  const action = act ? ACTIONS[act[2]!] : undefined;
  if (!act || !action || method !== "POST") return refuse(404, "No such route.");
  const bot = deps.bot(act[1]!);
  if (!bot) return refuse(404, "No such bot.");
  const body = record(request.body);
  // restore park int: the park_rev the owner saw is read BEFORE the phone's proof await and carried to the gate; a park that moved meanwhile answers confirm_expired
  const seenRev = deps.runtime.services()?.store.getPark(bot.id)?.parkRev;
  if (request.surface === "phone") {
    const refused = await deps.freshProof(bot.threadId, emailOwnerActionRequestId(action, bot.id), emailOwnerActionCard(action, bot.id, body), body);
    if (refused) return refused;
  }
  if (action !== "keep" && action !== "remove") return botAct(deps, bot, action, body);
  // r3.1 4.3 and contract round 4: a bot row Keep is tokenless, its Remove is tokened; desktop callers that still send confirm: true keep working
  const rowId = `bot:${bot.id}`, wantsHome = request.surface === "phone" || "token" in body;
  const done = async (answer: OwnerRouteAnswer): Promise<OwnerRouteAnswer> => {
    if (answer.status >= 400 && wantsHome && answer.body.rowId === undefined) return { status: answer.status, body: { ...answer.body, rowId } };
    return answer.status === 200 && wantsHome ? { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> } : answer;
  };
  const binding = deps.runtime.services()!.store.getBinding(bot.id);
  const park = binding?.state === "removal_parked" ? deps.parks?.list().find(item => item.botId === bot.id) : undefined;
  if (park) {
    if (park.state === "keep_pending") return done(refuse(409, ownerRouteLine("keep_pending"), { code: "keep_pending" }));
    if (action === "remove" && tokensOf(deps).check(body.token, parkScope(park, "remove"), clock(deps)) !== "ok") return done(refuse(409, ownerRouteLine("confirm_expired"), { code: "confirm_expired" }));
    const expect = { parkId: park.parkId, parkRev: seenRev ?? park.parkRev };
    const result = action === "keep" ? await deps.parks!.keep(bot.id, expect) : await deps.parks!.remove(bot.id, "bot_section", expect);
    return done(result.ok ? { status: 200, body: {} } : refuse(result.status, ownerRouteLine(result.code), { code: result.code }));
  }
  if (action === "remove" && body.confirm !== true) {
    if (typeof body.token !== "string" || !binding) return botAct(deps, bot, action, body, seenRev);
    if (tokensOf(deps).check(body.token, botScope(binding, "remove"), clock(deps)) !== "ok") return done(refuse(409, ownerRouteLine("confirm_expired"), { code: "confirm_expired" }));
    return done(await botAct(deps, bot, action, { ...body, confirm: true }, seenRev));
  }
  return done(await botAct(deps, bot, action, body, seenRev));
}

/** Contract round 4: Try again now, on a removing row. Runs the resumer once; the answer is the full home view. */
async function tryAgainNow(deps: OwnerRouteDeps, request: OwnerRouteRequest, botId: string): Promise<OwnerRouteAnswer> {
  const rowId = `removing:${botId}`, bot = deps.bot(botId);
  const body = record(request.body);
  if (request.surface === "phone") {
    const refused = await deps.freshProof(bot?.threadId ?? EMAIL_OWNER_PROOF_THREAD, emailOwnerActionRequestId("try_again", botId), emailOwnerActionCard("try_again", botId, body), body);
    if (refused) return refused;
  }
  const services = deps.runtime.services()!;
  const row = services.store.getBinding(botId);
  if (!row || (row.state !== "removing" && row.state !== "remove_requested")) return refuse(409, ownerRouteLine("inbox_gone"), { code: "inbox_gone", rowId });
  try { await services.bindings.reap(); } catch { /* the row keeps showing Removing */ }
  return { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> };
}

/** 7.2 and 7.3: Keep and Remove for an address whose bot is gone. The token is the one this view minted for exactly this park revision. */
async function parkedAct(deps: OwnerRouteDeps, request: OwnerRouteRequest, botId: string, act: "keep" | "remove"): Promise<OwnerRouteAnswer> {
  const rowId = `parked:${botId}`, body = record(request.body);
  if (!deps.parks) return refuse(404, "No such route.");
  if (request.surface === "phone") {
    const action = act === "keep" ? "parked_keep" : "parked_remove";
    const refused = await deps.freshProof(EMAIL_OWNER_PROOF_THREAD, emailOwnerActionRequestId(action, botId), emailOwnerActionCard(action, botId, body), body);
    if (refused) return refused;
  }
  if (deps.bot(botId)) return refuse(409, EMAIL_OWNER_COPY.actionFailed, { code: "not_orphan", rowId });
  const park = deps.parks.list().find(item => item.botId === botId);
  if (!park) return refuse(409, ownerRouteLine("inbox_gone"), { code: "inbox_gone", rowId });
  if (park.state === "keep_pending") return refuse(409, ownerRouteLine("keep_pending"), { code: "keep_pending", rowId });
  if (tokensOf(deps).check(body.token, parkScope(park, act), clock(deps)) !== "ok") return refuse(409, ownerRouteLine("confirm_expired"), { code: "confirm_expired", rowId });
  const expect = { parkId: park.parkId, parkRev: park.parkRev };
  const result = act === "keep" ? await deps.parks.keep(botId, expect) : await deps.parks.remove(botId, "orphan", expect);
  if (!result.ok) return refuse(result.status, ownerRouteLine(result.code), { code: result.code, rowId });
  return { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> };
}

/** The restore-job batch builds the inventory confirm; until it lands the action is in the view and the route refuses plainly. */
async function confirmInventory(deps: OwnerRouteDeps, request: OwnerRouteRequest): Promise<OwnerRouteAnswer> {
  const body = record(request.body);
  if (request.surface === "phone") {
    const refused = await deps.freshProof(EMAIL_OWNER_PROOF_THREAD, emailOwnerActionRequestId("confirm_inventory", "restore"), emailOwnerActionCard("confirm_inventory", "restore", body), body);
    if (refused) return refused;
  }
  // r3.4d J2: ready = the restore job finished a blind restore and its inventory check is pending (restoreCheck). The confirm removes the durable check; nothing pending is not ready.
  if (!deps.restoreCheck?.()) return refuse(409, ownerRouteLine("restore_not_ready"), { code: "restore_not_ready", rowId: "restore_check:home" });
  // L7: success only when the check was really consumed.
  if (!deps.confirmRestoreCheck?.()) return refuse(409, ownerRouteLine("restore_not_ready"), { code: "restore_not_ready", rowId: "restore_check:home" });
  return { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> };
}

/** r6 F1, site 6: an account-scope owner call names the owner ref read at its start (it acts only on the token's own account). */
const ownerNow = (deps: OwnerRouteDeps) => deps.runtime.client.currentOwnerRef?.() ?? "";

/** 2.6 data folder lost: an inbox of this account whose bot is not on this install, listed under "Email addresses from another setup". */
async function otherSetups(deps: OwnerRouteDeps): Promise<EmailStatusView["otherSetups"]> {
  const store = deps.runtime.services()!.store;
  const listed = await deps.runtime.client.listInboxesView(ownerNow(deps));
  if (listed.kind !== "ok") return undefined;
  // T7c: a park that never learned its address, whose inbox Flux still lists, takes the listed address (park_rev + 1); only then does the owner see it by name
  for (const park of store.parks()) {
    if (park.address || !park.inboxId) continue;
    const item = (listed.body.data ?? []).find(entry => entry.id === park.inboxId && entry.state !== "deleted");
    if (item && typeof item.address === "string" && item.address) store.casPark(park.botId, park.parkRev, { address: item.address });
  }
  const known = new Set([...store.bindings().map(row => row.inboxId), ...store.tombstones().map(tomb => tomb.inboxId), ...store.parks().map(park => park.inboxId)].filter(Boolean));
  return (listed.body.data ?? [])
    .filter(item => typeof item.id === "string" && item.state !== "deleted" && item.state !== "closing" && !known.has(item.id) && !(typeof item.bot_id === "string" && deps.bot(item.bot_id)))
    .map(item => ({ inboxId: item.id, address: typeof item.address === "string" ? item.address : null }));
}

/** Remove for an address from another setup (desktop only): DELETE #7 with the owner token; a 202 is enough for this list. */
async function removeOtherSetup(deps: OwnerRouteDeps, request: OwnerRouteRequest, inboxId: string): Promise<OwnerRouteAnswer> {
  const rowId = `other_setup:${inboxId}`, body = record(request.body);
  // contract round 4: the phone now removes these too, with its fresh proof over the exact act
  if (request.surface === "phone") {
    const refused = await deps.freshProof(EMAIL_OWNER_PROOF_THREAD, emailOwnerActionRequestId("other_setup_remove", inboxId), emailOwnerActionCard("other_setup_remove", inboxId, body), body);
    if (refused) return refused;
  }
  const listed = await otherSetups(deps);
  if (!listed) return refuse(503, ownerRouteLine("other_setup_unavailable"), { code: "other_setup_unavailable", rowId }); // Flux did not answer the listing: say so, never "not from another setup"
  const item = listed.find(entry => entry.inboxId === inboxId);
  if (!item) return refuse(404, "That address is not from another setup.", { rowId });
  const tokened = typeof body.token === "string";
  if (tokened ? tokensOf(deps).check(body.token, otherScope(item.inboxId, item.address), clock(deps)) !== "ok" : !(request.surface === "desktop" && body.confirm === true))
    return tokened ? refuse(409, ownerRouteLine("confirm_expired"), { code: "confirm_expired", rowId }) : refuse(400, "Confirm to remove this address.", { code: "confirm_required", rowId });
  const answer = await deps.runtime.services()!.bindings.gate.deleteInbox({ kind: "foreign", inboxId }, null);
  if (isGateRefusal(answer)) return refuse(409, ownerRouteLine(answer.code), { code: answer.code, rowId });
  if (answer.kind === "ok" || answer.kind === "held" || (answer.kind === "refused" && answer.status === 404)) return { status: 200, body: await statusView(deps, request.surface === "desktop") as unknown as Record<string, unknown> };
  const refusedCode = (answer.kind === "refused" ? answer.code : null) ?? "unavailable";
  return refuse(answer.kind === "refused" ? answer.status : 503, ownerRouteLine(refusedCode), { code: refusedCode, rowId });
}

async function statusView(deps: OwnerRouteDeps, desktop: boolean): Promise<EmailStatusView> {
  const caps = deps.runtime.probe.current() ?? {};
  const price = deps.runtime.probe.priceNote();
  const limits: Record<string, number> = {};
  for (const [key, value] of Object.entries(caps.limits ?? {})) if (typeof value === "number" && Number.isFinite(value)) limits[key] = value;
  const store = deps.runtime.services()!.store;
  // 2.6: an owner removal, and a deleted bot's committed intent, show "Removing [address]" until Flux confirms
  const removing = store.bindings().filter(row => row.state === "removing" || row.state === "remove_requested").map(row => ({ botId: row.botId, address: row.address }));
  let accountSends: EmailStatusView["accountSends"];
  let others: EmailStatusView["otherSetups"];
  if (deps.runtime.secrets?.owner()) {
    try {
      const settings = await deps.runtime.client.getSettings(ownerNow(deps));
      const lim = settings.kind === "ok" ? settings.body.limits ?? {} : {};
      if (typeof lim.account_sends_today === "number" && typeof lim.account_sends_per_day === "number") accountSends = { today: lim.account_sends_today, perDay: lim.account_sends_per_day };
    } catch { /* the line waits for the next read */ }
    try { others = await otherSetups(deps); } catch { /* listed on the next open */ }
  }
  return {
    enabled: true, accountState: typeof caps.account_state === "string" ? caps.account_state : "active", termsVersion: typeof caps.terms_version === "string" ? caps.terms_version : null,
    // 2.0: the one price line, desktop only and only where Flux lets it show
    ...(desktop && price && (price.surfaces.length === 0 || price.surfaces.includes("desktop")) ? { priceNote: price.note } : {}),
    limits, removing,
    ...(accountSends ? { accountSends } : {}),
    ...(others?.length ? { otherSetups: others } : {}),
    rows: buildRows({ tokens: tokensOf(deps), at: clock(deps), bindings: store.bindings(), bot: id => deps.bot(id), parks: deps.parks?.list() ?? [], otherSetups: others ?? [], restoreCheck: deps.restoreCheck?.() ?? false }),
    // 2.4, section 8: whether owner acts can run, and the owner token's health
    ...(deps.runtime.secrets?.unavailable ? { unavailable: { why: deps.runtime.secrets.unavailable, line: deps.runtime.secrets.unavailable === "cloud" ? EMAIL_OWNER_COPY.cloudNotYet : EMAIL_OWNER_COPY.storeUnavailable } } : {}),
    ownerSignedIn: Boolean(deps.runtime.secrets?.owner()), ownerKeyLine: deps.runtime.ownerKeyLine?.() ?? null,
    // 1.0.11: an account already on with eligible: false (credit, capacity) still hears why
    reasonLine: deps.runtime.probe.eligibilityReasonLine(),
    ...statusStamp(deps),
  };
}

/** EMAIL-CAPS-CACHE-1011: which saved key the answer belongs to (a fingerprint), when it was read, and rule 5's note after a failed read. */
function statusStamp(deps: OwnerRouteDeps): Pick<EmailStatusView, "accountRef" | "readAt" | "staleNote"> {
  const accountRef = deps.runtime.probe.accountRef(), readAt = deps.runtime.probe.readAt();
  return {
    ...(accountRef ? { accountRef } : {}), ...(typeof readAt === "number" ? { readAt } : {}),
    ...(deps.runtime.probe.stale() ? { staleNote: EMAIL_STATUS_COPY.staleNote } : {}),
  };
}

async function account(deps: OwnerRouteDeps, request: OwnerRouteRequest): Promise<OwnerRouteAnswer> {
  if (request.surface !== "desktop") return refuse(403, EMAIL_OWNER_COPY.computerOnly);
  const body = record(request.body);
  const services = deps.runtime.services()!;
  if (body.on === true) {
    // r4 section 1: no durable key store this run: no Flux call
    if (deps.runtime.secrets?.available === false) return storeOff(deps);
    // EMAIL-CAPS-CACHE-1011: consent never rests on an answer read only from disk; with no #31 answer in this run, read it now
    if (!deps.runtime.probe.readInSession()) { try { await deps.runtime.probe.refresh(); } catch { /* answered below */ } }
    if (!deps.runtime.probe.readInSession()) return refuse(503, EMAIL_STATUS_COPY.consentOffline, { code: "flux_unavailable" });
    const terms = typeof body.acceptTermsVersion === "string" ? body.acceptTermsVersion : deps.runtime.probe.current()?.terms_version;
    if (!terms) return refuse(400, ownerRouteLine("terms_not_accepted"), { code: "terms_not_accepted" });
    const answer = await deps.runtime.client.enable(terms, ownerNow(deps));
    if (answer.kind !== "ok") return failed(answer);
    services.bindings.accountState(true);
  } else if (body.on === false) {
    // 2.0: Off only after the owner confirmed the exact line
    if (body.confirm !== true) return refuse(400, EMAIL_SETUP_COPY.accountOffConfirm, { code: "confirm_required" });
    const answer = await deps.runtime.client.disable(EMAIL_SETUP_COPY.accountOffConfirm, ownerNow(deps));
    if (answer.kind !== "ok") return failed(answer);
    services.bindings.accountState(false);
  } else return refuse(400, "Say on or off.");
  try { await deps.runtime.probe.refresh(); } catch { /* the last answer stands */ }
  if (!deps.runtime.enabled()) return { status: 200, body: { enabled: false } };
  return { status: 200, body: await statusView(deps, true) as unknown as Record<string, unknown> };
}

/** r4 section 1: bot email is off this run (no durable key store): the owner's line, and no Flux call was made. */
function storeOff(deps: OwnerRouteDeps): OwnerRouteAnswer {
  return refuse(503, deps.runtime.secrets?.unavailable === "cloud" ? EMAIL_OWNER_COPY.cloudNotYet : EMAIL_OWNER_COPY.storeUnavailable, { code: "email_store_unavailable" });
}

function failed(answer: { kind: string; code?: string; status?: number; reason?: string }): OwnerRouteAnswer {
  const code = answer.kind === "refused" ? answer.code ?? "unavailable" : answer.kind === "uncertain" && answer.reason === "no_credential" ? "owner_required" : "unavailable";
  const status = answer.kind === "refused" ? (answer.status && answer.status >= 400 && answer.status < 500 ? answer.status : 502) : code === "owner_required" ? 403 : 503;
  return refuse(status, ownerRouteLine(code), { code });
}

async function botAct(deps: OwnerRouteDeps, bot: { id: string; name: string; threadId: string }, action: EmailOwnerAction, body: Record<string, unknown>, parkRev?: number): Promise<OwnerRouteAnswer> {
  const services = deps.runtime.services()!;
  const { store, bindings } = services;
  const now = (deps.now ?? Date.now)();
  const binding = store.getBinding(bot.id);
  const view = async (): Promise<OwnerRouteAnswer> => ({ status: 200, body: await botView(deps, bot) as unknown as Record<string, unknown> });
  // r2.5: Flux's bot key switch is off, so setup left nothing behind; the owner sees the same dark answer as every other route
  const dark = (): OwnerRouteAnswer => refuse(404, EMAIL_OWNER_COPY.notAvailable, { code: "email_dark" });
  const live = (row: BindingRow | null): row is BindingRow => Boolean(row?.inboxId) && (row!.state === "active" || row!.state === "paused" || row!.state === "grace" || row!.state === "billing_hold");
  switch (action) {
    case "setup": {
      if (deps.runtime.secrets?.available === false) return storeOff(deps);
      // r5: a setup records the owner credential it starts on, so the owner must be signed in first
      if (!deps.runtime.secrets?.owner()) return refuse(403, ownerRouteLine("owner_required"), { code: "owner_required" });
      if (binding && binding.state !== "failed") return refuse(409, "This bot already has an email address.");
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (!USERNAME.test(username)) return refuse(400, EMAIL_OWNER_COPY.invalidUsername);
      if (!displayName || displayName.length > 64 || CONTROL.test(displayName)) return refuse(400, "Give the address a display name of up to 64 characters.");
      await bindings.enable(bot.id, { username, displayName });
      if (deps.runtime.mailboxes?.get(bot.id)) return refusedTransport();
      return store.getBinding(bot.id) ? view() : dark();
    }
    case "retry":
      if (binding?.state !== "failed") return refuse(409, "There is nothing to retry.");
      await bindings.enable(bot.id, {});
      return store.getBinding(bot.id) ? view() : dark();
    case "pause": case "resume": case "reconnect": {
      if (action === "resume") {
        const note = typeof body.note === "string" ? body.note.trim() : "";
        if (!note || note.length > 500) return refuse(400, EMAIL_OWNER_COPY.resumeNoteNeeded);
      }
      // 2.3: Reconnect on a live binding whose key Flux refused gives the bot a new email key (mint, check #5, save, revoke the old one)
      if (action === "reconnect" && binding && LIVE_BINDING_STATES.has(binding.state) && deps.runtime.keyRejected?.(bot.id)) {
        // SR20: a send left `unknown` cannot settle while this key is refused, so it does not hold the rotation; the new key reads it at once
        const rotated = await bindings.rotateKey(bot.id, botId => services.send.canRotate(botId, true));
        if (!rotated.ok) return refuse(rotated.code === "sends_in_flight" ? 409 : rotated.code === "email_dark" ? 404 : 503, ownerRouteLine(rotated.code), { code: rotated.code });
        await services.send.recheckUnknown(bot.id);
        return view();
      }
      const result = action === "pause" ? await bindings.pause(bot.id) : action === "resume" ? await bindings.resume(bot.id) : await bindings.reconnect(bot.id);
      if (!result.ok) return refuse(result.status, ("detail" in result && result.detail ? result.detail : ownerRouteLine(result.code)), { code: result.code });
      return view();
    }
    case "remove":
      if (body.confirm !== true) return refuse(400, EMAIL_SETUP_COPY.removeConfirm(binding?.address ?? "this address", bot.name), { code: "confirm_required" });
      if (!binding) return refuse(404, "This bot has no email address.");
      try { await bindings.remove(bot.id, parkRev); } catch (error) { if (error instanceof RemovalRefused) return refuse(409, ownerRouteLine(error.code), { code: error.code }); throw error; }
      return view();
    case "keep": {
      // design 3.2: "Removing: undo until [date]" with Keep address (#37); also a closing inbox Flux closed (billing, account)
      const result = await bindings.keep(bot.id);
      if (!result.ok) return refuse(result.status, ownerRouteLine(result.code), { code: result.code });
      return view();
    }
    case "policy": {
      const policy = body.policy === "ask" || body.policy === "auto" ? body.policy : null;
      if (!policy) return refuse(400, "Choose who the bot can email without asking.");
      if (!binding) return refuse(404, "This bot has no email address.");
      await bindings.setPolicy(bot.id, policy);
      return view();
    }
    case "daily_cap": {
      // H69: Murage's own rule (no Flux call); the tool refuses the bot's 26th email of the UTC day while it is on.
      // A string, so the phone's fresh proof (emailOwnerActionCard signs string fields) covers the choice.
      if (body.cap !== "on" && body.cap !== "off") return refuse(400, "Choose on or off.");
      if (!binding) return refuse(404, "This bot has no email address.");
      store.setDailyCap(bot.id, body.cap === "on", now);
      return view();
    }
    case "trust_add": case "trust_remove": case "block_add": case "block_remove": {
      if (!live(binding)) return refuse(409, "Give this bot an address first.");
      const allow = action === "trust_add" || action === "trust_remove";
      // trusted: exact addresses only (contract r2.3); Never email: an address or a whole domain
      const entry = allow ? exactAddress(body.entry) : blockEntry(body.entry);
      if (!entry) return refuse(400, allow ? EMAIL_OWNER_COPY.invalidAddress : EMAIL_OWNER_COPY.invalidEntry);
      if (action === "trust_add" || action === "block_add") {
        const ownerRef = services.bindings.ownerRefFor(bot.id);
        if (!ownerRef) return refuse(409, ownerRouteLine("try_later"), { code: "try_later" });
        const answer = await deps.runtime.client.addRecipient(binding.inboxId!, entry, allow ? "allow" : "block", ownerRef);
        if (answer.kind === "refused" && answer.code === "domain_allow_not_available") return refuse(400, EMAIL_POLICY_COPY.domainAllowNotAvailable(bot.name), { code: answer.code });
        if (answer.kind !== "ok") return failed(answer);
        store.addTrusted(bot.id, entry, allow ? "allow" : "block", "owner", now);
      } else {
        const kept = store.trustedEntries(bot.id).find(item => item.entry === entry && item.rule === (allow ? "allow" : "block"));
        const ownerRef = services.bindings.ownerRefFor(bot.id);
        if (!ownerRef) return refuse(409, ownerRouteLine("try_later"), { code: "try_later" });
        const answer = await deps.runtime.client.removeRecipient(binding.inboxId!, entry, ownerRef);
        if (answer.kind !== "ok" && !(answer.kind === "refused" && answer.status === 404)) return failed(answer);
        if (kept) store.removeTrusted(bot.id, entry);
      }
      return view();
    }
  }
}

/** The bot's Email section (section 6 states, 3.3 row, 3.5 lists and Activity). Reads #5 for a live binding. */
export async function botView(deps: Pick<OwnerRouteDeps, "runtime">, bot: { id: string; name: string; installedPackage?: { emailIntent?: "was-on" } }): Promise<EmailBotView> {
  const services = deps.runtime.services()!;
  const { store, bindings } = services;
  let row = store.getBinding(bot.id);
  let pause: { reason?: string; resumable_by?: string } | null = null;
  let sendsToday: number | undefined, dailyCap: number | undefined;
  if (row && LIVE_BINDING_STATES.has(row.state)) {
    try { const fresh = await bindings.refresh(bot.id); row = fresh.row; pause = fresh.pause; sendsToday = fresh.sendsToday; dailyCap = fresh.dailyCap; } catch { /* the stored state stands */ }
  }
  const sends = store.sendsOfBot(bot.id, ALL_STATES);
  const waiting = sends.filter(send => send.state === "awaiting_owner" || send.state === "held").length;
  const state = row?.state ?? null;
  const supportOnly = pause?.resumable_by !== undefined && pause.resumable_by !== "owner";
  const panelLine = state === "active" ? (typeof sendsToday === "number" && typeof dailyCap === "number" ? EMAIL_OWNER_COPY.sentToday(sendsToday, dailyCap) : null)
    : state === "paused" ? (supportOnly ? EMAIL_OWNER_COPY.supportPausedLine : EMAIL_OWNER_COPY.pausedLine(bot.name))
    : state === "billing_hold" ? EMAIL_OWNER_COPY.holdLine(bot.name)
    : state === "grace" ? EMAIL_OWNER_COPY.graceLine(bot.name)
    : state === "closing" ? EMAIL_OWNER_COPY.closingLine(row?.closingUntil ?? null)
    : state === "account_off" ? EMAIL_SETUP_COPY.accountOff
    : state === "failed" ? bindingFailureLine(row?.failure)
    : state === "provisioning" ? EMAIL_SETUP_COPY.provisioning
    : state === "removing" || state === "remove_requested" ? EMAIL_OWNER_COPY.removingLine(row?.address ?? "this address", state === "remove_requested" ? row?.closingUntil ?? null : null)
    : state === "removal_parked" ? EMAIL_OWNER_COPY.parkedLine(row?.address ?? "this address")
    : state === "restored_unverified" ? EMAIL_SETUP_COPY.reconnect : null;
  const held = bindings.heldBots().includes(bot.id);
  const label = (source: string) => EMAIL_POLICY_COPY.sources[source] ?? EMAIL_POLICY_COPY.sources.owner!;
  const entries = store.trustedEntries(bot.id);
  const trusted: EmailTrustEntry[] = entries.filter(item => item.rule === "allow").map(item => ({ entry: item.entry, source: item.source, sourceLabel: label(item.source) }));
  const blocked: EmailTrustEntry[] = entries.filter(item => item.rule === "block").map(item => ({ entry: item.entry, source: item.source, sourceLabel: label(item.source) }));
  const activity = sends.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).flatMap(send => {
    const address = send.kind === "reply" && send.summary.replySource ? send.summary.replySource.from : send.summary.to[0];
    // H82 E8 (MAIN-RULING :20709): a spend wait with no release waits on a paused inbox; it is shown with the existing paused line, not left unseen
    const pausedWait = state === "paused" && send.state === "prepared" && send.code === "spend_limit" && !releasedFor(send);
    const line = pausedWait ? (supportOnly ? EMAIL_OWNER_COPY.supportPausedLine : EMAIL_OWNER_COPY.pausedLine(bot.name)) : activityLine(send.state, send.why, send.code, address);
    return line ? [{ ref: emailRef(send.sendId), line, at: send.createdAt }] : [];
  });
  return {
    botId: bot.id, botName: bot.name, state, address: row?.address ?? null, chip: headerChip(state, waiting, row?.address ?? null), panelLine,
    failure: state === "failed" ? bindingFailureLine(row?.failure) : null,
    policy: row?.policy ?? "auto", policyPending: store.getPolicySync(bot.id)?.state === "pending", dailyCap: store.dailyCapOn(bot.id),
    trusted, blocked, activity, waiting, pauseReason: state === "paused" ? (pause?.reason ?? null) : null,
    // 5.2: the bot never sees these; the owner does, from the envelope cache (no subject, no text)
    filtered: row?.inboxId ? store.receivedEvents(row.inboxId, 100).filter(event => isFilteredMail(event.data)).slice(0, 50).flatMap(event => {
      const from = addrSpec(event.data.from);
      return from ? [{ id: event.eventId, from, reason: filteredReason(event.data), at: event.receivedAt }] : [];
    }) : [],
    // section 8 / G15: the bot's own key health; Reconnect rotates a refused key (2.3)
    keyLine: row && LIVE_BINDING_STATES.has(row.state) ? deps.runtime.botKeyLine?.(bot.id) ?? null : null,
    keyRejected: Boolean(row && LIVE_BINDING_STATES.has(row.state) && deps.runtime.keyRejected?.(bot.id)),
    // r6 4b: the inbox waits for the owner check; its emails are held and the panel says so in one plain line
    ...(held ? { held: true } : {}),
    // section 7: an imported bot that had an address where it came from (email always starts off after import)
    importOffer: !row && bot.installedPackage?.emailIntent === "was-on" ? EMAIL_SETUP_COPY.importOffer : null,
  };
}
