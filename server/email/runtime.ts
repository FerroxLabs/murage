import { readTurnPolicy } from "../decision/index.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bot email wiring of the server (BOT-EMAIL-MURAGE-109 2.0, 3.1 to 3.4), in one module so index.ts keeps thin hooks only.
// A connected mailbox works independently of the Flux capability probe. Otherwise, dark launch: only the capability probe reaches Flux while email is off. Local restart repair can read existing state while off.
// The email tables, send service, tools and tick mount only after Flux answered enabled: true for the saved account.
import { markTurnEmailDerived, persistTurnMarks, type TurnMarkStore } from "./external-marks.ts";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { EmailCapabilityProbe } from "./capabilities.ts";
import { FluxEmailClient, type StoredRestoreOutcome } from "./flux-email-client.ts";
import { EmailSecretStore, credentialFingerprint, emailCredentialProvider, type EmailSecretsPersist } from "./email-secrets.ts";
import { expectedBotKey } from "./retired-keys.ts";
import { adoptLegacyParks } from "./restore.ts";
import { EmailStore, LIVE_BINDING_STATES, TERMINAL_SEND_STATES, type BindingState } from "./email-store.ts";
import { EmailSendService, type EmailOutcomeEvent, type SendServiceOptions } from "./send-service.ts";
import { EmailTools, type EmailToolResult } from "./tools.ts";
import { authorizeEmailCall, emailMounts, EMAIL_UNAVAILABLE, EMAIL_OFF, EMAIL_DISCONNECTED, EMAIL_MOUNT_STATES, type EmailCallLive, type EmailMountInput, type EmailMountVerdict } from "./admission.ts";
import { emailTurns, recordEmailTurn } from "./email-turns.ts";
import { isEmailToolName } from "../drivers/email-tool-schemas.ts";
import type { SendRow } from "./email-store.ts";
import { EmailCards, fencedEmailHost, type EmailCardHost } from "./cards.ts";
import { deleteScope, tokensFor, type ParkRecord } from "./owner-view.ts";
import { isGateRefusal } from "./removal-gate.ts";
import { EmailBindingService, commitDeletionIntent, recordDeletionIntent, withdrawDeletionIntent } from "./binding-service.ts";
import { EmailEventReader, type EmailArrival } from "./event-reader.ts";
import type { BotRecord } from "../store.ts";
import { MailAccounts } from "../mailbox/accounts.ts";
import { EmailKeyHealth } from "./key-health.ts";

export const FLUX_API_BASE = "https://api.fluxrouter.ai";
export const FLUX_APP_BASE = "https://fluxrouter.ai";
const INSTALL_ID_SCOPE = "install-id";
const TICK_MS = 30_000;
/** Live bindings are re-read from #5 this often (pause and hold notices, section 6). */
const BINDING_REFRESH_TICKS = 20;
/** Retention (Astra r1 High): one prune pass at boot and then once an hour of ticks, each step bounded to EMAIL_PRUNE_BATCH rows. */
export const PRUNE_TICKS = 120;
export const EMAIL_PRUNE_BATCH = 500;
/** Cached Flux events outlive Flux's own 7-day replay window (contract 5), so a replayed event is still known and never handled twice. */
export const EMAIL_EVENT_KEEP_MS = 30 * 86_400_000;
const EVER_ENABLED_SCOPE = "ever-enabled";

import type {ServiceAuthorityReader} from '../narrow-denials.ts';

export interface EmailRuntimeOptions {
  authorityFor?: ServiceAuthorityReader;
  /** True while a restore job is open (restore-job.ts restoreWindowOpen): the RemovalGate refuses every removal. */
  restoreWindow?: () => boolean;
  /** The saved Flux account key (flux-config.ts fluxKey()); only #31 uses it. */
  accountKey: () => string | null;
  /** fprod3 N5: the server's botFenced; the client refuses a send for such a bot before it leaves */
  botFenced?: (botId: string) => boolean;
  /** the bot whose conversation a thread is (the card host's fence resolves a thread call to its bot) */
  botOfThread?: (threadId: string) => string | undefined;
  /** database.ts database() */
  database: () => DatabaseSync;
  /** database.ts transaction, as fn => transaction(() => fn()) */
  transaction: <T>(fn: () => T) => T;
  fetch?: typeof fetch;
  apiBase?: string;
  appBase?: string;
  now?: () => number;
  /** Hands every key change to the desktop shell's secret storage. */
  persistSecrets?: EmailSecretsPersist;
  /** r4 section 1: why the key store cannot hold bot email keys this run ("cloud" home, or "store": no shell), so bot email stays off. */
  secretsUnavailable?: "cloud" | "store";
  secretsDurable?: () => Promise<boolean>;
  workspaceRoot: (botId: string, threadId: string) => string | undefined;
  bot: (botId: string) => BotRecord | undefined;
  /** H34 (MAIN-RULING :19967): the bot's current level, for a send decided after its turn ended (the send service reads "ask" without it). */
  botLevel?: SendServiceOptions["botLevel"];
  /** H82: the private cold authority and its source predicate (index.ts, beside postLimitOffer). */
  coldAuthority?: SendServiceOptions["coldAuthority"];
  releaseProof?: SendServiceOptions["releaseProof"];
  /** `ended(sendId)`: the send row is gone or ended, read from the local tables only (email on or off). */
  releaseOrphanProofs?: (ended: (sendId: string) => boolean) => Promise<void>;
  coldSourceOk?: SendServiceOptions["coldSourceOk"];
  notDirect?: SendServiceOptions["notDirect"];
  sourceRoutine?: SendServiceOptions["sourceRoutine"];
  onOutcome?: (event: EmailOutcomeEvent) => void;
  onChange?: (row: SendRow) => void;
  /** The thread side of the email card (index.ts); without it no card, outcome row or notification is made. */
  cardHost?: EmailCardHost;
  /** 5.2: the owner's arrival notice on the bot's main thread (one row per batch per bot, the first sender and how many more). Owner-only,
   *  never a turn. Filtered mail (spam, blocked, unauthenticated) makes no notice; it is listed under Filtered in the panel. */
  onArrival?: (botId: string, threadId: string, notice: { from: string; more: number }) => void;
  log?: (line: string) => void;
  /** The wait between confirming key reads on a key revoke 404 (binding-service KEY_CONFIRM_WAIT_MS); tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** 2.6 boot: whether the bot's deletion proof (botDeletionKey) exists. Absent = false: an intent without proof waits (L2). */
  deletionProof?: (botId: string) => boolean;
  /** False keeps email off on this host whatever Flux answers (capabilities.ts `offered`). */
  offered?: () => boolean;
  /** EMAIL-CAPS-CACHE-1011: DATA_DIR/email-capabilities.json, the last definitive #31 answer for the saved key (caps-file.ts). */
  capsFile?: string;
  /** Told after every capability read lands, so the app reads the status again (the emailStatus socket frame). */
  onStatus?: () => void;
  /** NOLIMITS v1 V6 (b): a marked No limits lane turn; its sends always wait on the Send / Don't send card. */
  holdForOwner?: (threadId: string, botId: string, generation: string) => boolean;
  /** MAIN-RULING :35078 Q2 + :35374: the owner's own email order held a secret-shaped value and was confirmed sent (the flag in that chat). */
  onOwnerSecret?: (threadId: string) => void;
  /** Crash harness only: named durable boundaries of the removal and Keep paths (binding-service.ts C4..C14). A no-op in production. */
  checkpoint?: (name: string) => void;
}

type Services = { db: DatabaseSync; store: EmailStore; send: EmailSendService; tools: EmailTools; bindings: EmailBindingService; cards: EmailCards | null; events: EmailEventReader };

/** Turn marks (5.4) kept as cursor rows `turn-mark:<threadId>`: no new table, and a restore drops them with the other cursors. */
const TURN_MARK_SCOPE = "turn-mark:";
const SESSION_FROM_SCOPE = "session-from:";
function turnMarksIn(store: EmailStore): TurnMarkStore {
  return {
    all: () => store.cursorScopes(TURN_MARK_SCOPE).map(scope => scope.slice(TURN_MARK_SCOPE.length)),
    add: threadId => store.setCursor(`${TURN_MARK_SCOPE}${threadId}`, "1", Date.now()),
    remove: threadId => store.clearCursor(`${TURN_MARK_SCOPE}${threadId}`),
    sessionFrom: (threadId, instanceId) => {
      const raw = store.getCursor(`${SESSION_FROM_SCOPE}${threadId}:${instanceId}`);
      const seq = raw === null ? NaN : Number(raw);
      return Number.isFinite(seq) ? seq : undefined;
    },
    setSessionFrom: (threadId, instanceId, seq) => store.setCursor(`${SESSION_FROM_SCOPE}${threadId}:${instanceId}`, String(seq), Date.now()),
  };
}

export class EmailRuntime {
  readonly secrets: EmailSecretStore;
  readonly mailboxes: MailAccounts;
  readonly client: FluxEmailClient;
  readonly probe: EmailCapabilityProbe;
  /** Section 8: per-credential health (each bot's email key and the owner token). */
  readonly health: EmailKeyHealth;
  private current: Services | null = null;
  /** LEDGER-1027: the send service the Flux-off expiry uses when email is not live (never this.current: nothing mounts, polls or reads as on). */
  private kept: Services | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticks = 0;
  /** When prune() last ran: a clock that moved on by an hour or more (sleep, a long pause) prunes on the next tick, not 120 ticks later. */
  private prunedAt: number;
  /** EMAIL-CAPS-CACHE-1011: bumped by start() and stop(); boot work that started under an older value does nothing more. */
  private epoch = 0;
  private stopped = false;
  /** start() ran: the first on after it runs the boot work. Before start() an on starts the tick only, as 1.0.10. */
  private started = false;
  /** The boot work (recover, reconcile, cards) ran, or is running, for this start. */
  private booted = false;
  private booting: Promise<void> | null = null;

  private readonly options: EmailRuntimeOptions;
  constructor(options: EmailRuntimeOptions) {
    this.options = options;
    this.prunedAt = (options.now ?? Date.now)();
    this.secrets = new EmailSecretStore(options.persistSecrets, { unavailable: options.secretsUnavailable ?? null });
    this.mailboxes = new MailAccounts(options, this.secrets);
    this.secrets.setConfirmation(options.secretsDurable);
    this.health = new EmailKeyHealth({ now: options.now });
    const account = () => {
      // 1.0.11: the saved key has no email scope (403 email_scope_required, e.g. a dashboard key): once the owner signs in, the
      // capability read goes on the email:owner token, which Flux minted for this account
      const owner = this.probe?.useOwnerKey() ? this.secrets.owner() : null;
      if (owner) return owner;
      const key = options.accountKey();
      return key ? { token: key, keyId: `account:${credentialFingerprint(key)}` } : null;
    };
    this.client = new FluxEmailClient({
      fetch: options.fetch ?? fetch, apiBase: options.apiBase ?? FLUX_API_BASE, appBase: options.appBase ?? FLUX_APP_BASE,
      // EMAIL-ACCOUNT-CHANGE r3: a bot key is used only when the database names it (retired-keys.ts) and the shell has it on disk
      credentials: emailCredentialProvider(this.secrets, account, (botId, inboxId) => { const store = this.services()?.store; return store ? expectedBotKey(store, botId, inboxId) : null; }),
      observe: (ref, outcome) => this.health.observe(ref, outcome),
      ...(options.botFenced ? { botFenced: options.botFenced } : {}),
      // r6 F1b: a charge (send, reply) on an inbox whose owner is unproven is refused here with no request, even if it slipped past the fence
      gate: ref => (ref.kind === "bot" && ref.charge === true && this.current?.bindings.ownerProven(ref.botId) === false ? { kind: "local_refused", code: "owner_unproven" } as const : this.health.gate(ref)),
      restoreOutcomes: {
        read: id => JSON.parse(this.services()?.store.getCursor(`restore-result:${id}`) ?? "null") as StoredRestoreOutcome | null,
        write: (id, value) => {
          const services = this.services();
          if (!services) throw new Error("email restore outcome store unavailable");
          services.store.setCursor(`restore-result:${id}`, JSON.stringify(value), (options.now ?? Date.now)());
        },
      },
    });
    this.probe = new EmailCapabilityProbe({
      client: this.client, accountRef: () => { const key = options.accountKey(); return key ? credentialFingerprint(key) : null; },
      ownerKeySaved: () => this.secrets.owner() !== null, now: options.now,
      capsFile: options.capsFile, log: options.log, onRead: () => options.onStatus?.(),
      ...(options.offered ? { offered: options.offered } : {}),
    });
    // EMAIL-CAPS-CACHE-1011: the first on of a start runs the boot work once (a start that began with no definitive answer included);
    // a later on starts the tick as before, and off stops it as before
    this.probe.onChange(enabled => {
      if (this.stopped) return;
      if (!enabled) { this.stopTick(); if (this.started) this.startTick(); return; }
      if (this.started && !this.booted) { this.booted = true; this.booting = this.runBoot(this.epoch, false); }
      else this.startTick();
    });
  }

  /** Section 8.3: from start on, no INSERT into email_parks can run through this connection (restore preparation, the Cloud marker consumer and legacy
   *  adoption run before, on their own). A park is never created at runtime; dynamic SQL the structure test cannot see aborts here. */
  private fenceParks(): void {
    try {
      const db = this.options.database();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_parks'").get()) db.exec("CREATE TEMP TRIGGER IF NOT EXISTS email_parks_no_insert BEFORE INSERT ON main.email_parks BEGIN SELECT RAISE(ABORT,'park_insert_at_runtime'); END");
    } catch (error) { this.options.log?.(`[email] park fence: ${(error as Error)?.message ?? error}`); }
  }

  /** The launch switch (2.0). */
  enabled(): boolean { return this.probe.emailEnabled(); }
  emailLive(): boolean { return this.enabled() || this.mailboxes.exists(); }
  /** MAIN-RULING :32158: retention and the 72 h expiry run while any email record is kept, with Flux off and no mailbox too; none kept, no timer. */
  private keepsRecords(): boolean { return this.emailLive() || this.sendsKept(); }
  private sendsKept(): boolean {
    try {
      const db = this.options.database();
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_sends'").get() && !!db.prepare("SELECT 1 FROM email_sends LIMIT 1").get();
    } catch { return false; }
  }

  /** The store, send service and tools, made on first use while enabled (the tables with them) and again when the database handle
   *  changes. Null while email is off: nothing is created. */
  services(): Services | null {
    if (!this.emailLive()) return null;
    const db = this.options.database();
    if (this.current?.db === db) return this.current;
    const services = this.build(db);
    if (this.current) this.current.events.stop();
    this.current = services;
    if (this.timer) services.events.start();
    return services;
  }

  /** LEDGER-1027: with Flux off and no mailbox, the 72 h expiry still ends a kept waiting email, at start and on the tick (its card and the
   *  bot hear it, and retention can then take it). Built only where email records are kept; none kept, nothing is made or written. */
  private keptServices(): Services | null {
    const db = this.options.database();
    if (this.current?.db === db) return this.current;
    if (!this.sendsKept()) return null;
    const live = this.services();
    if (live) return live;
    if (this.kept?.db !== db) this.kept = this.build(db, true);
    return this.kept;
  }

  private build(db: DatabaseSync, expiryOnly = false): Services {
    const store = new EmailStore(db, { transaction: this.options.transaction });
    if (this.started) this.fenceParks();
    persistTurnMarks(turnMarksIn(store));
    let installId = store.getCursor(INSTALL_ID_SCOPE);
    if (!installId) { installId = randomUUID(); store.setCursor(INSTALL_ID_SCOPE, installId, (this.options.now ?? Date.now)()); }
    const send = new EmailSendService({
      store, mailboxes: this.mailboxes, client: this.client, installId, now: this.options.now, expiryOnly, authorityFor: this.options.authorityFor, botLevel: this.options.botLevel,
      // r4 section 2 / r6 4b: no send starts while a rotation is under way or the inbox owner is unproven; binding-scoped owner calls carry the proven record
      fence: botId => bindingsRef.current?.holdsSends(botId) ?? false,
      ownerRefFor: botId => bindingsRef.current?.ownerRefFor(botId) ?? null,
      coldAuthority: this.options.coldAuthority, releaseProof: this.options.releaseProof, coldSourceOk: this.options.coldSourceOk, notDirect: this.options.notDirect, sourceRoutine: this.options.sourceRoutine,
      onWaitingSibling: (sendId, siblingSendId, revision) => { try { cardsRef.current?.waitingSibling(sendId, siblingSendId, revision); } catch { /* note only */ } },
      log: line => this.options.log?.(`[email] ${line}`),
      onRefusal: (code, botId, fields) => {
        void this.probe.noteRefusal(code).catch(() => undefined);
        // Flux #519: 403 email_scope_required names the scope it wanted; owner-side log only (scope names, never a key)
        if (code === "email_scope_required") this.options.log?.(`[email] Flux asked for scope ${(Array.isArray(fields?.required) ? fields.required : []).map(item => String(item).replace(/[^\w:.-]/g, "").slice(0, 40)).join(",") || "unknown"}`);
        if (botId) { try { bindingsRef.current?.noteRefusal(botId, code, fields); } catch { /* the next #5 read mirrors it */ } }
      },
      // the card follows its row and the bot hears the outcome (4.1, 4.6); a view never decides a transition
      ownerLine: row => cardsRef.current?.ownerLine(row),
      onOutcome: event => { try { cardsRef.current?.outcome(event); } catch (error) { this.options.log?.(`[email] outcome row: ${(error as Error)?.message ?? error}`); } this.options.onOutcome?.(event); },
      ...(this.options.onOwnerSecret ? { onOwnerSecret: this.options.onOwnerSecret } : {}),
      onChange: row => { try { cardsRef.current?.sync(row); } catch (error) { this.options.log?.(`[email] card: ${(error as Error)?.message ?? error}`); } this.options.onChange?.(row); },
    });
    const cardsRef: { current: EmailCards | null } = { current: null };
    const bindingsRef: { current: EmailBindingService | null } = { current: null };
    cardsRef.current = this.options.cardHost ? new EmailCards({
      store, send, mainThread: botId => this.options.bot(botId)?.threadId, host: this.options.botFenced ? fencedEmailHost(this.options.cardHost, this.options.botFenced, threadId => this.options.botOfThread?.(threadId)) : this.options.cardHost, now: this.options.now,
      // earned trust (3.5): Add writes the exact address to Flux with the email:owner token, then the local list
      addTrusted: async (botId, address) => {
        const inboxId = store.getBinding(botId)?.inboxId;
        if (!inboxId) return { ok: false, code: "no_inbox" };
        const ownerRef = bindingsRef.current?.ownerRefFor(botId);
        if (!ownerRef) return { ok: false, code: "try_later" };
        // Given up before the approval queue's own ten seconds (decision/implementation.ts, deliver): a late answer there loses the offer.
        const answer = await this.client.addRecipient(inboxId, address, "allow", ownerRef, 8_000);
        return answer.kind === "ok" ? { ok: true } : { ok: false, code: answer.kind === "refused" ? answer.code : "unavailable" };
      },
    }) : null;
    const bindings = new EmailBindingService({
      store, client: this.client, secrets: this.secrets, installId, now: this.options.now, sleep: this.options.sleep, botExists: botId => Boolean(this.options.bot(botId)), checkpoint: this.options.checkpoint, restoreWindow: this.options.restoreWindow,
      withdrawSends: (botId, reason) => { send.withdrawAllForBot(botId, reason); },
      withdrawUndispatched: botId => { send.withdrawUndispatchedForBot(botId, "account_off"); },
      onRefusal: code => { void this.probe.noteRefusal(code).catch(() => undefined); },
      onOps: line => this.options.log?.(`[email-ops] ${line.kind} bot=${line.botId} inbox=${line.gen.inboxId} since=${line.window.closingSinceMs} ${line.text}`),
      // r3.4d parkUnauthorized: the one runtime park INSERT (adoptLegacyParks, on a binding already moved to removal_parked) runs with the INSERT fence lifted, then the fence is back
      adoptParks: () => { const db = this.options.database(); try { db.exec("DROP TRIGGER IF EXISTS temp.email_parks_no_insert"); adoptLegacyParks(db); } finally { this.fenceParks(); } },
      // section 6: pause and hold raise one email-status notice per inbox per state change, on the bot's own thread
      onStateChange: row => {
        const threadId = this.options.bot(row.botId)?.threadId;
        if (threadId) cardsRef.current?.bindingNotice(row.botId, threadId, row.inboxId, row.state);
        this.current?.events.wake();
      },
    });
    bindingsRef.current = bindings;
    // section 8: this install has had email on (the Flux line may show if the key is later lost)
    if (this.enabled() && store.getCursor(EVER_ENABLED_SCOPE) !== "1") store.setCursor(EVER_ENABLED_SCOPE, "1", (this.options.now ?? Date.now)());
    const tools = new EmailTools({
      store, send, client: this.client, workspaceRoot: this.options.workspaceRoot, bot: this.options.bot, now: this.options.now,
      onRefusal: code => { void this.probe.noteRefusal(code).catch(() => undefined); },
      ...(this.options.holdForOwner ? { holdForOwner: this.options.holdForOwner } : {}),
      onUnknownCode: code => this.options.log?.(`[email] Flux answered an unlisted code: ${code.replace(/[^\w.-]/g, "").slice(0, 60)}`),
    });
    const events = new EmailEventReader({
      store, client: this.client, send, bindings, enabled: () => this.enabled(), now: this.options.now, log: this.options.log,
      onRefusal: code => { void this.probe.noteRefusal(code).catch(() => undefined); },
      onArrivals: (botId, arrivals) => this.arrived(botId, arrivals),
    });
    return { db, store, send, tools, bindings, cards: cardsRef.current, events };
  }

  /** 5.2: one owner notice per bot per batch; filtered mail makes none. */
  private arrived(botId: string, arrivals: EmailArrival[]): void {
    const shown = arrivals.filter(item => !item.filtered);
    if (this.options.botFenced?.(botId)) return;
    const threadId = this.options.bot(botId)?.threadId;
    if (!shown.length || !threadId) return;
    this.options.onArrival?.(botId, threadId, { from: shown[0]!.from, more: shown.length - 1 });
  }

  /** Whether this install ever had email on (section 8). Reads only: no table is made while email is off. */
  everEnabled(): boolean {
    if (this.current) return true;
    try {
      const db = this.options.database();
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_event_cursor'").get()) return false;
      return (db.prepare("SELECT cursor FROM email_event_cursor WHERE scope=?").get(EVER_ENABLED_SCOPE) as { cursor?: string } | undefined)?.cursor === "1";
    } catch { return false; }
  }

  /** store.deleteBot's email hooks (2.6). They act whenever the email tables exist (email on or off now), never create them, never call
   * Flux; commit with email on also moves the binding to removing and wakes the reaper. */
  deletionHooks(): { record: (id: string) => void; withdraw: (id: string) => void; commit: (id: string, emailConfirm?: string) => void } {
    const present = (): EmailStore | null => {
      const services = this.services();
      if (services) return services.store;
      const db = this.options.database();
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_bindings'").get()) return null;
      return new EmailStore(db, { transaction: this.options.transaction });
    };
    const now = () => (this.options.now ?? Date.now)();
    return {
      record: id => { const store = present(); if (store) recordDeletionIntent(store, id, now()); },
      withdraw: id => { const store = present(); if (store) withdrawDeletionIntent(store, id); },
      commit: (id, emailConfirm) => {
        void this.mailboxes.reap().catch(() => undefined);
        const services = this.services();
        if (services && this.enabled()) {
          services.bindings.commitDeletionIntent(id);
          // r3.1 section 6: the delete counts as the owner's Remove of a parked inbox only with the confirmation the owner saw (a fresh read decides)
          const park = emailConfirm ? services.store.getPark(id) : null;
          if (park && this.confirmsDelete(emailConfirm!, park)) {
            const auth = services.bindings.gate.authorize({ kind: "park", botId: id, parkId: park.parkId, parkRev: park.parkRev, by: "bot_delete" });
            if (!isGateRefusal(auth)) {
              // as the owner's parked Remove (park-port.ts:33): the deleted bot's open sends end now, before any Flux call (the send tick runs before the removal resumer)
              if (auth.changed) services.send.withdrawAllForBot(id, "bot_deleted");
              void services.bindings.continueRemoval(auth.start, auth.authority).catch(() => undefined); return; }
          }
          void services.bindings.reap().catch(() => undefined); return;
        }
        const store = present(); if (store) commitDeletionIntent(store, id);
      },
    };
  }

  private confirmsDelete(token: string, park: { parkId: string; parkRev: number; botId: string; address: string | null; inboxId: string | null; keyId: string | null; state: string; remoteDeletedAt: number | null }): boolean {
    if (park.state !== "parked" || park.remoteDeletedAt !== null || !park.address) return false;
    return tokensFor(this).check(token, deleteScope(asParkRecord(park)), (this.options.now ?? Date.now)()) === "ok";
  }

  /** r3.1 section 6.1: what the Delete confirmation says about the bot's email. A parked address (named, not already gone at Flux) comes with the token minted
   *  from the same read; a live binding names its address with no token; anything else says nothing. */
  deletionPreviewEmail(botId: string): { address: string; confirm?: string } | null {
    const services = this.services();
    if (!services) return null;
    const park = services.store.getPark(botId);
    if (park) {
      if (park.state !== "parked" || park.remoteDeletedAt !== null || !park.address) return null;
      return { address: park.address, confirm: tokensFor(this).mint(deleteScope(asParkRecord(park)), (this.options.now ?? Date.now)()) };
    }
    const binding = services.store.getBinding(botId);
    return binding?.address && binding.inboxId && binding.state !== "removal_parked" ? { address: binding.address } : null;
  }

  /** G15: Flux refused this bot's stored email key; its tools stay unmounted until the key changes (Reconnect rotates it). */
  keyRejected(botId: string): boolean { return this.health.rejected(botId, this.secrets.botKey(botId)?.keyId); }

  /** Section 8 owner lines: the owner token's and this bot's key health, or null when nothing is wrong. */
  ownerKeyLine(): string | null { return this.health.line("owner", this.secrets.owner()?.keyId); }
  botKeyLine(botId: string): string | null { return this.health.line(`bot:${botId}`, this.secrets.botKey(botId)?.keyId); }

  /** The bot's binding state, or null (and no table made) while email is off. */
  bindingState(botId: string): BindingState | null {
    try { return this.services()?.store.getBinding(botId)?.state ?? null; } catch { return null; }
  }

  /** Boot: read the launch switch; when on, recover open sends and start the tick. Never throws.
   *  EMAIL-CAPS-CACHE-1011: the last definitive answer for the saved key is read from disk first. A cached on brings email up at once
   *  (local steps first, then the read and the 1.0.10 network steps in the background; start() does not wait for the network). With no
   *  cached on, start() reads #31 and, when it says on, runs the same boot work as 1.0.10 before it resolves. */
  async start(): Promise<void> {
    // 5.4: a turn mark a crash left behind holds again, email on or off now (only where the email tables already exist; none is made)
    try {
      const db = this.options.database();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_event_cursor'").get()) persistTurnMarks(turnMarksIn(new EmailStore(db, { transaction: this.options.transaction })));
    } catch { /* marks stay in memory */ }
    this.fenceParks();
    const epoch = ++this.epoch;
    this.stopped = false;
    this.started = true;
    await this.mailboxes.boot();
    if (epoch !== this.epoch) return;
    if (this.mailboxes.exists()) {
      this.startTick();
      if (this.mailboxes.list().some(box => this.mailboxes.sender(box.botId))) {
        await this.services()?.send.resumeMail(true).catch(() => this.options.log?.("[email] mailbox recovery unavailable"));
      }
    }
    this.booted = false;
    this.booting = null;
    try { this.probe.hydrate(); } catch { /* no cache: Checking until Flux answers */ }
    // on from the file alone: up at once, the network follows in the background
    if (this.enabled() && !this.probe.readInSession()) {
      this.booted = true;
      this.booting = this.runBoot(epoch, true);
      return;
    }
    try { await this.probe.refresh(); } catch { /* off until a later read says otherwise */ }
    if (epoch !== this.epoch) return;
    // a definitive on started the boot work (onChange); an answer already read in this process did not, so it starts here; wait for it, as 1.0.10 did
    if (this.enabled() && !this.booted) { this.booted = true; this.booting = this.runBoot(epoch, false); }
    if (this.booting) await this.booting;
    else await this.releaseOrphanProofs();
    // retention and the 72 h expiry do not depend on Flux: with it off (a mailbox, or one disconnected since) they run at start too
    if (epoch === this.epoch && !this.enabled()) {
      try { this.keptServices()?.send.expire(); } catch (error) { this.options.log?.(`[email] expiry: ${(error as Error)?.message ?? error}`); }
      this.prune();
      this.startTick();
    }
  }

  /** Resolves when this start's boot work has finished (or at once when none started). */
  async whenBooted(): Promise<void> { await this.booting; }

  private async releaseOrphanProofs(): Promise<void> {
    try { await this.options.releaseOrphanProofs?.(sendId => this.sendEnded(sendId)); }
    catch (error) { this.options.log?.(`[email] orphan proofs: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** :27049: a kill between a row's end and its item's cancel leaves the item; with email off recover() never runs, so the orphan sweep
   *  cancels it from the local row. No tables (email never used): nothing ended here. */
  private sendEnded(sendId: string): boolean {
    let store = this.services()?.store;
    if (!store) {
      const db = this.options.database();
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_sends'").get()) return false;
      store = new EmailStore(db, { transaction: this.options.transaction });
    }
    const row = store.getSend(sendId);
    return !row || TERMINAL_SEND_STATES.has(row.state);
  }

  /** The 1.0.10 boot work, unchanged in order. `cached`: email is up from the file, so the local steps run first and #31 is read before
   *  any network step; a definitive off on that read ends the boot (a later on runs it again). */
  private async runBoot(epoch: number, cached: boolean): Promise<void> {
    const live = () => epoch === this.epoch && !this.stopped;
    const settle = () => {
      // 2.5, 2.6: unfinished setups, removals and policy writes carry on before anything else reads a binding
      // 2.6 (Astra R4, L2): uncommitted bot-deletion intents are dropped (bot still here), promoted (bot gone with proof) or left for next boot
      try { this.services()?.bindings.settleDeletionIntents(botId => Boolean(this.options.bot(botId)), botId => this.options.deletionProof?.(botId) ?? false); } catch (error) { this.options.log?.(`[email] deletion intents: ${(error as Error)?.message ?? error}`); }
    };
    const rebuild = async () => {
      // 9.3: every card is rebuilt from its row
      try { this.services()?.cards?.rebuild(); } catch (error) { this.options.log?.(`[email] cards: ${(error as Error)?.message ?? error}`); }
      try { const services = this.services(); for (const row of services?.store.bindings() ?? []) await services?.cards?.syncTrustOffers(row.botId); } catch (error) { this.options.log?.(`[email] trust offers: ${String(error)}`); }
    };
    if (cached) {
      // local only: cards and the inbox panel answer from local rows at once
      settle(); await rebuild();
      try { await this.probe.refresh(); } catch { /* the cached answer stands */ }
      if (!live()) return;
      if (!this.enabled()) { this.booted = false; await this.releaseOrphanProofs(); return; }
    } else {
      if (!this.enabled()) return;
      settle();
    }
    try { await this.services()?.bindings.reconcileBindings(); if (!live()) return; await this.services()?.bindings.proveOwners(true); if (!live()) return; await this.services()?.bindings.reap(); } catch (error) { this.options.log?.(`[email] bindings: ${(error as Error)?.message ?? error}`); }
    if (!live()) return;
    // EMAIL-ACCOUNT-CHANGE: an account change a crash or an outage cut short (its pending mark) runs again, polling or not
    try { await this.services()?.events.reconcileAccount(true); } catch (error) { this.options.log?.(`[email] account change: ${(error as Error)?.message ?? error}`); }
    if (!live()) return;
    await this.releaseOrphanProofs();
    if (!live()) return;
    try { await this.services()?.send.recover(); } catch (error) { this.options.log?.(`[email] recovery did not finish: ${(error as Error)?.message ?? error}`); }
    if (!live()) return;
    // F4: a pending Flux approval with no local row lands on the bot's main thread (Don't send only)
    try { await this.services()?.send.adoptHolds(botId => this.options.bot(botId)?.threadId); } catch (error) { this.options.log?.(`[email] approvals: ${(error as Error)?.message ?? error}`); }
    if (!live()) return;
    // 9.3: every card is rebuilt from its row after the recovery settled what it could
    await rebuild();
    this.prune();
    this.startTick();
  }

  /** Retention: settled sends' frozen bytes after 30 days and their records after 180 (EmailStore.pruneSettledSends), cached events after
   *  EMAIL_EVENT_KEEP_MS; open sends are never touched. Bounded per pass; never throws. */
  prune(): { payloads: number; rows: number; events: number } | null {
    try {
      // with email off and no mailbox left, the rows a disconnected mailbox left behind still age out (no table is created here)
      const db = this.options.database();
      const store = this.services()?.store ?? (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='email_sends'").get()
        ? new EmailStore(db, { transaction: this.options.transaction }) : null);
      if (!store) return null;
      const now = (this.options.now ?? Date.now)();
      this.prunedAt = now;
      const sends = store.pruneSettledSends(now, undefined, undefined, EMAIL_PRUNE_BATCH);
      return { ...sends, events: store.pruneEvents(now - EMAIL_EVENT_KEEP_MS, EMAIL_PRUNE_BATCH) };
    } catch (error) {
      this.options.log?.(`[email] prune: ${(error as Error)?.message ?? error}`);
      return null;
    }
  }

  /** A cleared spending hold wakes the durable outbox even with no window. */
  async replaySpendWaits(): Promise<void> { if (this.enabled()) await this.services()?.send.replaySpendWaits(); }

  startTick(): void {
    if (this.stopped || !this.keepsRecords()) return;
    // 5.1: the one long-poll of this install (it idles while no binding can receive)
    if (this.enabled()) this.services()?.events.start();
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.keepsRecords()) { this.stopTick(); return; }
      const pruneDue = ++this.ticks % PRUNE_TICKS === 0 || (this.options.now ?? Date.now)() - this.prunedAt >= PRUNE_TICKS * TICK_MS;
      void this.mailboxes.reap().catch(() => undefined);
      if (this.current && this.mailboxes.exists()) void this.current.send.resumeMail(false).catch(() => undefined);
      if (!this.enabled()) {
        // a mailbox-only install keeps the 72 h expiry and the retention cadence with Flux off (settled bytes after 30 days, records after 180)
        try { this.keptServices()?.send.expire(); } catch { /* next tick */ }
        if (pruneDue) this.prune();
        return;
      }
      const services = this.services();
      if (!services) return;
      const refresh = this.ticks % BINDING_REFRESH_TICKS === 0;
      if (pruneDue) this.prune();
      void services.send.tick().then(async () => {
        await services.bindings.proveOwners();
        await services.bindings.retryStalledSetups();
        await services.events.reconcileAccount();
        await services.cards?.sweep(); services.cards?.digest();
        await services.bindings.resumeRemovals();
        await services.bindings.reap();
        if (refresh) for (const row of services.store.bindings()) if (LIVE_BINDING_STATES.has(row.state)) await services.bindings.refresh(row.botId).catch(() => undefined);
      }).catch(error => this.options.log?.(`[email] tick: ${(error as Error)?.message ?? error}`));
    }, TICK_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }
  private stopTick(): void { if (this.timer) clearInterval(this.timer); this.timer = null; this.current?.events.stop(); }
  stop(): void { this.mailboxes.closeReaders(); this.stopped = true; this.epoch++; this.booting = null; this.probe.stop(); this.stopTick(); }

  /** r6 4b: the email:owner token changed (a sign-in): every held inbox is proved again at once, ignoring the backoff. Never throws. */
  ownerChanged(): void { try { if (this.enabled()) void this.current?.bindings.proveOwners(true).catch(() => undefined); } catch { /* the tick proves it */ } }

  /** The mount (3.1, 3.2): the verdict, and on a mount the generation-bound record. Off: { mounted: false, line: null } with nothing read. */
  mount(generation: string, input: Omit<EmailMountInput, "enabled" | "binding">): EmailMountVerdict {
    // the server takes messages before the start step that runs start(): such a turn reads the saved answer too, so email that is on is not told as off
    if (!this.started) { try { this.probe.hydrate(); } catch { /* no cache: off until start() reads it */ } }
    const noLimits = readTurnPolicy({ threadId: input.threadId, generation })?.permission.noLimits === true;
    const sender = this.mailboxes.sender(input.bot.id);
    const mailboxId = sender?.inboxId ?? this.mailboxes.readable(input.bot.id)?.inbox_id;
    const binding = mailboxId ? "active" : this.enabled() && this.bindingState(input.bot.id);
    // a connected mailbox that is held for now (password change, restore, fence, secret storage): its email is on, not off
    if (!mailboxId && this.mailboxes.get(input.bot.id) && this.mailboxes.held(input.bot.id)) return { mounted: false, line: EMAIL_UNAVAILABLE };
    if (!binding || !EMAIL_MOUNT_STATES.has(binding)) return { mounted: false, line: EMAIL_OFF };
    let verdict: EmailMountVerdict;
    try { verdict = emailMounts({ ...input, noLimits, enabled: true, binding }); } catch (error) { this.options.log?.(`[email] mount: ${String(error)}`); return { mounted: false, line: noLimits ? "Email could not be loaded this time; try again shortly." : null }; }
    if (mailboxId && verdict.mounted) {
      const mode = sender && verdict.mode !== "read" ? "delegated" : "read";
      recordEmailTurn(generation, { botId: input.bot.id, threadId: input.threadId, mode, mailboxId, ...verdict.turn });
      return { ...verdict, mode };
    }
    // G15: a revoked or expired email key unmounts the tools (the owner sees the section 8 line and Reconnect)
    if (verdict.mounted && (this.keyRejected(input.bot.id) || !this.secrets.botKey(input.bot.id))) return { mounted: false, line: EMAIL_DISCONNECTED };
    if (verdict.mounted) recordEmailTurn(generation, { botId: input.bot.id, threadId: input.threadId, mode: verdict.mode, ...verdict.turn });
    return verdict;
  }

  /** One /api/internal/email/<tool> call: authorised against the record and current state, then handled. Every refusal is 403 with the
   *  fixed line, and Flux is never called for it. */
  async call(tool: string, claim: { botId: string; threadId: string; generation: string }, body: unknown, live: Omit<EmailCallLive, "enabled" | "binding">): Promise<{ status: number; body: EmailToolResult | { error: string } }> {
    try {
      if (!isEmailToolName(tool)) return { status: 404, body: { error: EMAIL_UNAVAILABLE } };
      const noLimits = readTurnPolicy({ threadId: claim.threadId, generation: claim.generation })?.permission.noLimits === true;
      const mailboxId = emailTurns.get(claim.generation)?.mailboxId;
      const sending = tool === "email_send" || tool === "email_reply";
      const mailbox = mailboxId && tool !== "email_send" ? this.mailboxes.reader(claim.botId, mailboxId) : undefined;
      if (mailboxId) {
        if (sending ? this.mailboxes.sender(claim.botId)?.inboxId !== mailboxId : !mailbox || tool === "email_trust_offer") return { status: 403, body: { error: EMAIL_UNAVAILABLE } };
      } else {
        // a mailbox bot's turn that holds no email record (the mount did not admit it) is never answered from the Flux branch: its email is on
        if (!emailTurns.has(claim.generation) && this.mailboxes.get(claim.botId)) return { status: 200, body: { isError: true, text: EMAIL_UNAVAILABLE } };
        if (!this.enabled() || !EMAIL_MOUNT_STATES.has(this.bindingState(claim.botId) as BindingState)) return { status: 200, body: { text: EMAIL_OFF } };
        if (this.keyRejected(claim.botId) || !this.secrets.botKey(claim.botId)) return { status: 200, body: { text: EMAIL_DISCONNECTED } };
      }
      const authorize = () => authorizeEmailCall(claim, tool, { ...live, noLimits: () => noLimits, enabled: () => !!mailboxId || this.enabled(),
        binding: botId => mailboxId ? "active" : this.bindingState(botId) });
      const verdict = authorize();
      if (!verdict.ok) return { status: 403, body: { error: verdict.line } };
      if (mailboxId && tool === "email_reply" && !mailbox) return { status: 200, body: { isError: true, text: "Turn on reading to reply to mail." } };
      const services = this.services();
      if (!services) return { status: 403, body: { error: EMAIL_UNAVAILABLE } };
      const record = mailboxId ? { ...verdict.record, mailboxId } : verdict.record;
      let result = await services.tools.handle(tool, record, claim.generation, body, mailbox);
      if (mailbox && (!authorize().ok || this.mailboxes.readable(claim.botId)?.inbox_id !== mailboxId)) {
        if (result.isError && this.mailboxes.get(claim.botId)?.state === "needs_password") return { status: 200, body: result };
        return { status: 403, body: { error: EMAIL_UNAVAILABLE } };
      }
      // 5.4: a turn that read mail marks the bot text rows it writes from here on
      if (tool === "email_read" || tool === "email_list") markTurnEmailDerived(claim.threadId);
      // 3.5: a recorded offer becomes the owner's proposal card (Murage's own record, never the bot's words)
      if (tool === "email_trust_offer" && !result.isError) {
        await services.cards?.syncTrustOffers(verdict.record.botId, noLimits ? claim.threadId : undefined);
        if (verdict.record.kind === "no-limits") {
          if (!services.cards || services.store.pendingTrustOffers(verdict.record.botId).some(offer => offer.threadId === claim.threadId)) throw new Error("Email trust could not be saved.");
          result = { text: "This address is trusted." };
        }
      }
      return { status: 200, body: result };
    } catch (error) {
      this.options.log?.(`[email] ${tool} failed: ${(error as Error)?.message ?? error}`);
      return { status: 200, body: { text: "Email could not do that this time; try again shortly.", isError: true } };
    }
  }
}

/** Stop (4.5): the stopped turn's email rows, by the same generation mapping the mount used. Never throws; off = nothing. */
export async function stopEmailForTurn(runtime: EmailRuntime, botId: string, generation: string | undefined, map: (generation: string) => number): Promise<void> {
  if (!generation || !runtime.emailLive() || !runtime.enabled() && !runtime.mailboxes.get(botId)) return;
  try { await runtime.services()?.send.stop(botId, map(generation)); } catch { /* the next tick retries withdraw_pending rows */ }
}

function asParkRecord(park: { parkId: string; parkRev: number; botId: string; address: string | null; inboxId: string | null; keyId: string | null; state: string; remoteDeletedAt: number | null }): ParkRecord {
  return { botId: park.botId, parkId: park.parkId, parkRev: park.parkRev, address: park.address, inboxId: park.inboxId, keyIds: park.keyId ? [park.keyId] : [], state: "parked", remoteDeleted: park.remoteDeletedAt !== null };
}
