import type { Bot, BotAnnouncement } from "./store";
import { fileDisplayOf, type BotFileDisplay } from "../../shared/file-display";

/** Every field written through the desktop's broad bot PATCH boundary. */

export type BotUpdatePatch = Partial<
  Pick<
    Bot,
    | "name"
    | "title"
    | "description"
    | "notifications"
    | "cloudBackend"
    | "autoStartVps"
    | "hostComputerConsent"
    | "color"
    | "mascotExpression"
    | "avatarUrl"
    | "avatarCrop"
    | "avatarZoom"
    | "avatarFocusX"
    | "avatarFocusY"
    | "autoApprove"
    | "fullAccess"
    | "noLimits"
    | "fullAccessChannelMessages"
    | "fullAccessSetupRequests"
    | "imageApproval"
    | "imageAskAfter"
    | "speakReplies"
    | "voice"
    | "pinned"
    | "hidden"
    | "sidebarHidden"
    | "section"
    | "pinnedMessageId"
    | "chiefOfStaff"
    | "individual"
    | "approvePeerComms"
    | "composio"
    | "browser"
    | "continuity"
    | "continuityOptions"
    | "browserProfile"
    | "modelSelection"
  >
> & {
  computer?: Bot["computer"] | null;
  fileDisplay?: BotFileDisplay;
  /** Rides the PATCH body only, as `chiefScope`: which tier a Chief
   * occupies. Named apart from the bot field it becomes because its values
   * are not the field's — "section" and null both mean "drop the workspace
   * tier", which the store spells as an absent field. It must never fold
   * into bot state; the reducer mirrors the tier optimistically and the
   * server's answer is authoritative. */
  chiefTier?: "workspace" | "section" | null;
  /** Rides the PATCH body only: the server's proof that the local-auto
   * warning dialog was shown (see server/index.ts's consent gate). It must
   * reach the wire inside the coalesced body and must never fold into bot
   * state — the queue strips it from every overlay it hands back. */
  acknowledgeLocalAuto?: boolean;
  /** Rides the PATCH body only: the one-time Full access warning was
   * confirmed (server/full-access.ts). Never folds into bot state. */
  acknowledgeFullAccess?: boolean;
  /** Rides the PATCH body only: the one-time No limits warning was confirmed. */
  acknowledgeNoLimits?: boolean;
  settingsScope?: "defaults";
};

export type BotStateOverlay = Omit<BotUpdatePatch, "fileDisplay" | "computer" | "acknowledgeLocalAuto" | "acknowledgeFullAccess" | "acknowledgeNoLimits" | "chiefTier" | "settingsScope"> & { computer?: Bot["computer"]; fileDisplay?: Bot["fileDisplay"] };

interface BotPatchQueueEntry {
  botId: string;
  fallback: BotAnnouncement;
  pending: BotUpdatePatch;
  inFlight: BotUpdatePatch;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  controller: AbortController | null;
  cancelled: boolean;
  idleWaiters: Array<() => void>;
  /** Who waits to hear whether the edits in `pending`, and those in `inFlight`, were written. */
  pendingWritten: Array<(written: boolean) => void>;
  sentWritten: Array<(written: boolean) => void>;
}

export interface BotPatchQueueOptions {
  delayMs?: number;
  /**
   * Cloud window (renderer served from murage-home://): the home may be unreachable, and a write must then FAIL AT ONCE,
   * not wait. Edits send without the debounce, and when a send fails every edit still waiting behind it is dropped with it
   * (rolled back and reported), so nothing is sent after the home comes back. Off (default): the desktop's behavior.
   */
  failFast?: boolean;
  send: (
    botId: string,
    patch: BotUpdatePatch,
    signal: AbortSignal,
  ) => Promise<BotAnnouncement>;
  /** The bot's whole record from the detail route (numbered, full instructions): never a roster preview, whose cut description
   * must never reach an editable field. */
  reconcile: (botId: string, signal: AbortSignal) => Promise<BotAnnouncement | null>;
  /** `settled`: after a refusal, the refused fields, which the record settles under the version rules (absent = cleared). */
  onAuthoritative: (bot: BotAnnouncement, optimisticOverlay: BotStateOverlay, settled?: ReadonlyArray<keyof BotStateOverlay>) => void;
  /** `rejected` is the patch the server refused, so the caller can say
   * what was refused in plain words. */
  onError: (error: Error, rejected: BotUpdatePatch) => void;
}

export interface BotPatchQueue {
  /** True once the server has answered that this edit is written; false when it was refused, dropped or cancelled. An edit
   * replaced by a later one before it was sent follows the one that replaced it. */
  enqueue: (botId: string, patch: BotUpdatePatch, fallback: BotAnnouncement) => Promise<boolean>;
  flush: (botId: string) => Promise<void>;
  overlayFor: (botId: string) => BotStateOverlay;
  cancel: (botId: string) => void;
  /** Undo a dispose. Exists for React StrictMode, whose dev-mode mount probe
   * runs the effect cleanup once against the SAME memoized queue — without
   * this, dispose() would permanently disable saving in development. */
  revive: () => void;
  dispose: () => void;
}

const hasFields = (patch: BotUpdatePatch): boolean => Object.keys(patch).length > 0;

/** What may fold back into renderer bot state: everything except the two
 * wire-only fields — the consent flag and the Chief's tier. One strip point
 * covers both overlay paths. */
const stateOverlay = (patch: BotUpdatePatch): BotStateOverlay => {
  const { acknowledgeLocalAuto: _ack, acknowledgeFullAccess: _fullAck, acknowledgeNoLimits: _noLimitsAck, chiefTier: _tier, settingsScope:_scope, ...fields } = patch;
  const { computer, fileDisplay, ...rest } = fields;
  return { ...rest, ...(Object.hasOwn(fields, "computer") ? { computer: computer ?? undefined } : {}),
    ...(fileDisplay === undefined ? {} : { fileDisplay: fileDisplayOf(fileDisplay) }) };
};

/** The record fields a refused patch wrote: the fields the re-read settles (store.tsx reduceBotPatched `settled`). A refused
 * PATCH changed nothing, so the re-read usually carries the held copy's own number, and a same-number record only fills fields
 * the held copy lacks (BOTADDED-DESIGN-V3 §2.5); the settled keys take the record's value, absent included, under the
 * version rules, so the refused optimistic values leave the screen and no served value ever bypasses admission. */
const settledKeys = (rejected: BotUpdatePatch): ReadonlyArray<keyof BotStateOverlay> =>
  Object.keys(stateOverlay(rejected)) as Array<keyof BotStateOverlay>;

/**
 * A per-bot mutation lane: edits debounce together, requests never overtake
 * one another, and every response/error is folded back from an authoritative
 * server bot while preserving only edits that were made later.
 */
export function createBotPatchQueue(options: BotPatchQueueOptions): BotPatchQueue {
  const entries = new Map<string, BotPatchQueueEntry>();
  const failFast = options.failFast === true;
  const delayMs = failFast ? 0 : options.delayMs ?? 400;
  let disposed = false;

  const tell = (waiting: Array<(written: boolean) => void>, written: boolean) => { for (const answer of waiting.splice(0)) answer(written); };

  const settleIfIdle = (entry: BotPatchQueueEntry) => {
    if (entry.running || entry.timer !== null || hasFields(entry.pending)) return;
    entries.delete(entry.botId);
    for (const resolve of entry.idleWaiters.splice(0)) resolve();
  };

  const drain = async (entry: BotPatchQueueEntry): Promise<void> => {
    if (disposed || entry.running || entry.timer !== null || !hasFields(entry.pending)) return;
    entry.running = true;
    const patch = entry.pending;
    entry.pending = {};
    entry.inFlight = patch;
    entry.sentWritten = entry.pendingWritten;
    entry.pendingWritten = [];
    const controller = new AbortController();
    entry.controller = controller;

    try {
      const bot = await options.send(entry.botId, patch, controller.signal);
      if (disposed || entry.cancelled) return;
      entry.fallback = bot;
      options.onAuthoritative(bot, stateOverlay(entry.pending));
      tell(entry.sentWritten, true);
    } catch (caught) {
      if (!disposed && !entry.cancelled) {
        // A rejected patch is no longer optimistic. Re-read before rolling back
        // because a lost HTTP response may still have committed and broadcast.
        entry.inFlight = {};
        tell(entry.sentWritten, false);
        if (failFast) tell(entry.pendingWritten, false);
        // failFast: edits queued behind the failed send go down with it. They would otherwise be sent the moment the
        // home returns, which is exactly the replay the Cloud window must never do.
        const dropped = failFast ? entry.pending : {};
        if (failFast) entry.pending = {};
        const refused = failFast ? { ...patch, ...dropped } : patch;
        let bot: BotAnnouncement | null = entry.fallback;
        try {
          bot = await options.reconcile(entry.botId, controller.signal);
          if (bot) entry.fallback = bot;
        } catch {
          // The captured pre-edit bot is safer than leaving rejected input in
          // state when the reconciliation request is unavailable too.
        }
        // Deletion may cancel this lane while the re-read is in flight. Folding
        // that result back into state would resurrect the deleted bot.
        if (disposed || entry.cancelled) return;
        if (bot) options.onAuthoritative(bot, stateOverlay(entry.pending), settledKeys(refused));
        options.onError(caught instanceof Error ? caught : new Error(String(caught)), refused);
      }
    } finally {
      entry.controller = null;
      entry.inFlight = {};
      entry.running = false;
      if (!disposed && !entry.cancelled) {
        if (hasFields(entry.pending) && entry.timer === null) void drain(entry);
        settleIfIdle(entry);
      }
    }
  };

  const schedule = (entry: BotPatchQueueEntry) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void drain(entry);
    }, delayMs);
  };

  return {
    enqueue(botId, patch, fallback) {
      if (disposed || !hasFields(patch)) return Promise.resolve(false);
      const entry = entries.get(botId) ?? {
        botId,
        fallback,
        pending: {},
        inFlight: {},
        timer: null,
        running: false,
        controller: null,
        cancelled: false,
        idleWaiters: [],
        pendingWritten: [],
        sentWritten: [],
      };
      entries.set(botId, entry);
      entry.pending = { ...entry.pending, ...patch };
      const written = new Promise<boolean>((resolve) => entry.pendingWritten.push(resolve));
      schedule(entry);
      return written;
    },

    flush(botId) {
      const entry = entries.get(botId);
      if (!entry) return Promise.resolve();
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const idle = new Promise<void>((resolve) => entry.idleWaiters.push(resolve));
      void drain(entry);
      settleIfIdle(entry);
      return idle;
    },

    overlayFor(botId) {
      const entry = entries.get(botId);
      return entry ? stateOverlay({ ...entry.inFlight, ...entry.pending }) : {};
    },

    cancel(botId) {
      const entry = entries.get(botId);
      if (!entry) return;
      entry.cancelled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.controller?.abort();
      tell(entry.sentWritten, false);
      tell(entry.pendingWritten, false);
      entries.delete(botId);
      for (const resolve of entry.idleWaiters.splice(0)) resolve();
    },

    revive() {
      disposed = false;
    },

    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        entry.cancelled = true;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.controller?.abort();
        tell(entry.sentWritten, false);
        tell(entry.pendingWritten, false);
        for (const resolve of entry.idleWaiters.splice(0)) resolve();
      }
      entries.clear();
    },
  };
}
