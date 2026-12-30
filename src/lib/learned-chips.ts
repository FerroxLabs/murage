// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The app's side of the "learned from that" chip: what to ask the harness for
// and what each tap does. A chip only ever comes from the harness's stored
// learning events (GET /api/bots/:id/lessons?threadId=), so nothing here
// invents one.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, useStore, visibleMessages } from "@/state/store";
import { REMEMBERED_EVENT, TEMPLATE_COUNTS, type ChipItem } from "../../shared/learned-chip";
import { requestLearningAction } from "./memory-learning";

type Request = (path: string, init?: RequestInit) => Promise<any>;

export const chipsPath = (botId: string, threadId: string) => `/api/bots/${encodeURIComponent(botId)}/lessons?threadId=${encodeURIComponent(threadId)}`;

/** The chips under one thread's replies, by reply id, in the order stored. */
export async function fetchChips(request: Request, botId: string, threadId: string): Promise<Map<string, ChipItem[]>> {
  const answer = await request(chipsPath(botId, threadId));
  if (!Array.isArray(answer?.chips)) throw new Error("Missing reply details");
  const out = new Map<string, ChipItem[]>();
  for (const item of answer.chips as ChipItem[]) {
    if (!item?.eventId || !item.replyMessageId) continue; // no stored event, no chip
    const list = out.get(item.replyMessageId);
    if (list) list.push(item);
    else out.set(item.replyMessageId, [item]);
  }
  return out;
}

/** A memory the worker just stored, as the live frame carries it, read into a chip item.
 * Null unless every part is there: no event id, no text, no reply to sit under, no chip. */
export function rememberedItemFromFrame(frame: unknown): { botId: string; threadId: string; item: ChipItem } | null {
  const f = (frame ?? {}) as Record<string, unknown>;
  const text = typeof f.text === "string" ? f.text.trim() : "";
  // An automatic skill or routine change (learning.improved): the "improved how it does X" chip, with Undo.
  if (f.kind === "learning.improved") {
    const template = typeof f.template === "number" ? f.template : 0;
    if (typeof f.botId !== "string" || !f.botId || typeof f.threadId !== "string" || !f.threadId || typeof f.eventId !== "string" || !f.eventId
      || typeof f.replyMessageId !== "string" || !f.replyMessageId || !text || !Number.isInteger(template) || template < 1 || template > TEMPLATE_COUNTS.improved) return null;
    return { botId: f.botId, threadId: f.threadId,
      item: { eventId: f.eventId, kind: "improved", group: "improved", template, text, state: "active", undoneAt: null, replyMessageId: f.replyMessageId,
        procedureKind: f.procedureKind === "routine" ? "routine" : "skill", actions: { edit: false, undo: true, forget: false, notQuite: false, notExample: false, restorable: false } } };
  }
  const template = typeof f.template === "number" ? f.template : 0;
  if (typeof f.botId !== "string" || !f.botId || typeof f.threadId !== "string" || !f.threadId || typeof f.eventId !== "string" || !f.eventId
    || typeof f.replyMessageId !== "string" || !f.replyMessageId || !text || !Number.isInteger(template) || template < 1 || template > TEMPLATE_COUNTS.remembered) return null;
  const entry = typeof f.recordId === "string" && f.recordId && Number.isInteger(f.recordVersion) ? { recordId: f.recordId, recordVersion: f.recordVersion as number, edited: false } : null;
  return {
    botId: f.botId, threadId: f.threadId,
    item: { eventId: f.eventId, kind: "remembered", group: "remembered", template, text, state: "active", undoneAt: null, replyMessageId: f.replyMessageId, ...(entry ?? {}),
      // Edit is the Memory view's own correction, so it needs the entry to point at.
      actions: { edit: entry !== null, undo: false, forget: true, notQuite: false, notExample: false, restorable: false } },
  };
}

/** The list with one more item under its reply. An item already there (same event) is not added twice,
 * so a reply keeps one chip and the chip merges its items. */
export function withChipItem(map: ReadonlyMap<string, readonly ChipItem[]>, item: ChipItem): Map<string, readonly ChipItem[]> {
  const next = new Map(map);
  const list = next.get(item.replyMessageId) ?? [];
  if (!list.some(existing => existing.eventId === item.eventId)) next.set(item.replyMessageId, [...list, item]);
  return next;
}

const newKey = () => `chip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export interface LearnedChipHandlers {
  /** Undo a lesson, Forget a memory, or "Not an example": the same two actions the learning list uses. */
  undo(item: ChipItem): Promise<void>;
  /** Keep: brings back what was just undone, within 30 seconds. */
  keep(item: ChipItem): Promise<void>;
  /** Edit the words (lessons). */
  edit(item: ChipItem, text: string): Promise<void>;
  /** "Keep it?": one tap makes a waiting suggestion a lesson. Ignoring it costs nothing. */
  keepSuggestion(item: ChipItem): Promise<void>;
}

/** The default taps. Forget on a memory chip is the same undo as the Memory list's: it archives the entry. */
export function chipHandlers(request: Request, botId: string): LearnedChipHandlers {
  const act = async (action: "learning-undo" | "learning-keep", item: ChipItem) => { await requestLearningAction(request, { action, eventId: item.eventId }); };
  return {
    async undo(item) {
      if (item.kind === "lesson") {
        if (!item.lessonId || item.lessonVersion === undefined) throw new Error("Missing lesson version");
        await request(`/api/bots/${encodeURIComponent(botId)}/lessons/${encodeURIComponent(item.lessonId)}`, {
          method: "DELETE", headers: { "Idempotency-Key": newKey() }, body: JSON.stringify({ expectedRevision: item.lessonVersion }),
        });
      } else if (item.kind === "remembered" && item.edited) {
        if (!item.recordId || !item.recordVersion) throw new Error("Missing memory version");
        await request("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "archive", id: item.recordId, version: item.recordVersion }) });
      } else await act("learning-undo", item);
    },
    async keep(item) {
      if (item.kind !== "remembered") return act("learning-keep", item);
      if (!item.recordId || !item.recordVersion) throw new Error("Missing memory version");
      await request("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "restore-archive", id: item.recordId, version: item.recordVersion }) });
    },
    async keepSuggestion(item) {
      if (!item.lessonId || item.lessonVersion === undefined) throw new Error("This cannot be kept here.");
      await request(`/api/bots/${encodeURIComponent(botId)}/learning/suggestions/${encodeURIComponent(item.lessonId)}/apply`, {
        method: "POST", headers: { "Idempotency-Key": newKey() }, body: JSON.stringify({ expectedRevision: item.lessonVersion }),
      });
    },
    async edit(item, text) {
      if (item.kind === "remembered" && item.recordId && item.recordVersion !== undefined) {
        await request("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "correct", id: item.recordId, version: item.recordVersion, text }) });
        return;
      }
      if (item.kind !== "lesson" || !item.lessonId || item.lessonVersion === undefined) throw new Error("This cannot be edited here.");
      await request(`/api/bots/${encodeURIComponent(botId)}/lessons/${encodeURIComponent(item.lessonId)}`, {
        method: "PATCH", headers: { "Idempotency-Key": newKey() }, body: JSON.stringify({ expectedRevision: item.lessonVersion, text }),
      });
    },
  };
}

export interface ThreadChips {
  /** The stored chips under each reply of this conversation, by reply id. */
  byReply: ReadonlyMap<string, readonly ChipItem[]>;
  handlers: LearnedChipHandlers;
  reload(): void;
  readBack(item: ChipItem): Promise<ChipItem | null | undefined>;
  botId?: string;
  scope: string;
  latest?: string;
  speakers: ReadonlyMap<string, string>;
}

export function useThreadChips(botId: string, threadId: string, busy: boolean, hold?: { before(): void }): ThreadChips {
  return useChips([botId], threadId, busy, hold, botId);
}

// ---- Rooms: several member bots share one thread; the ledger is per bot. ----

/** A bot's chips with each item tagged by that bot. */
export function tagChipItems(map: ReadonlyMap<string, readonly ChipItem[]>, botId: string): Map<string, ChipItem[]> {
  return new Map(Array.from(map, ([reply, items]) => [reply, items.map(item => ({ ...item, botId }))] as const));
}

/** Several members' chip maps as one, by reply id; an event already there is not added twice. */
export function mergeChipMaps(maps: ReadonlyArray<ReadonlyMap<string, readonly ChipItem[]>>): Map<string, readonly ChipItem[]> {
  const out = new Map<string, ChipItem[]>();
  const seen = new Set<string>();
  for (const map of maps) for (const [reply, items] of map) {
    const list = out.get(reply) ?? [];
    for (const item of items) {
      if (seen.has(item.eventId)) continue;
      seen.add(item.eventId);
      list.push(item);
    }
    out.set(reply, list);
  }
  return out;
}

/** Every member's stored chips for the room's thread. A member whose read fails adds nothing. */
export async function fetchRoomChips(request: Request, memberBotIds: readonly string[], threadId: string): Promise<Map<string, readonly ChipItem[]>> {
  const maps = await Promise.all(memberBotIds.map(id => fetchChips(request, id, threadId).then(map => tagChipItems(map, id), () => new Map<string, ChipItem[]>())));
  return mergeChipMaps(maps);
}

/** A live "remembered" frame belongs to this room only when it is for the room's thread and from a member. */
export const roomFrameAccepted = (parsed: { botId: string; threadId: string }, memberBotIds: readonly string[], threadId: string): boolean =>
  parsed.threadId === threadId && memberBotIds.includes(parsed.botId);

/** Taps go to the bot that learned the thing; an untagged item goes to `fallbackBotId`. */
export function roomChipHandlers(request: Request, fallbackBotId: string): LearnedChipHandlers {
  const forItem = (item: ChipItem) => chipHandlers(request, item.botId ?? fallbackBotId);
  return { undo: item => forItem(item).undo(item), keep: item => forItem(item).keep(item), edit: (item, text) => forItem(item).edit(item, text), keepSuggestion: item => forItem(item).keepSuggestion(item) };
}

export function useRoomChips(memberBotIds: readonly string[], threadId: string, busy: boolean, hold?: { before(): void }): ThreadChips {
  return useChips(memberBotIds, threadId, busy, hold);
}

const empty = new Map<string, readonly ChipItem[]>();
function useChips(members: readonly string[], threadId: string, busy: boolean, hold?: { before(): void }, botId?: string): ThreadChips {
  const { state } = useStore();
  const scope = JSON.stringify([threadId, botId, members]);
  const ids = useMemo(() => [...members], [scope]);
  const bot = botId && state.bots.find(b => b.id === botId && b.threadId === threadId);
  const messages = bot ? visibleMessages(bot) : state.groups.find(g => g.threadId === threadId)?.messages;
  const speakers = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages ?? []) {
      const id = botId ?? m.from?.botId;
      if (m.role === "bot" && id && ids.includes(id) && !m.withheldFromBots) map.set(m.id, id);
    }
    return map;
  }, [botId, ids, messages]);
  let last;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const row = messages![i]!;
    if (row.role === "user" || row.kind === "text") { last = row; break; }
  }
  const latest = last && speakers.has(last.id) ? last.id : undefined;
  const [shown, setShown] = useState({ scope, map: empty });
  const sequence = useMemo(() => ({ current: 0, live: true }), [scope]);
  const holdRef = useRef(hold);
  holdRef.current = hold;
  const read = useCallback(async (item?: ChipItem) => {
    if (!sequence.live) return;
    const ticket = ++sequence.current;
    const owner = item?.botId ?? botId;
    try {
      const unavailable = new Set<string>();
      const lists = await Promise.all(ids.map(async id => {
        try {
          const map = await fetchChips(api, id, threadId);
          return botId ? map : tagChipItems(map, id);
        } catch (error) {
          if (owner === id) throw error;
          unavailable.add(id);
          return empty;
        }
      }));
      if (ticket !== sequence.current) return;
      const map = botId ? lists[0]! : mergeChipMaps(lists);
      let current = item && map.get(item.replyMessageId)?.find(row => row.eventId === item.eventId && row.botId === item.botId);
      if (!current && item?.kind === "remembered" && item.recordId && item.recordVersion) {
        const { record } = await api("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "inspect", id: item.recordId, version: item.recordVersion }) });
        if (ticket !== sequence.current || record?.id !== item.recordId || record.version !== item.recordVersion) return;
        if (record.state === "archived" && record.text) {
          current = { ...item, text: "", state: "undone", actions: { ...item.actions, restorable: true } };
        }
      }
      holdRef.current?.before();
      setShown(previous => {
        if (!unavailable.size || previous.scope !== scope) return { scope, map };
        // A failed read says nothing about removal. Keep only those members' last known rows.
        const kept = new Map<string, ChipItem[]>();
        for (const [reply, items] of previous.map) {
          const rows = items.filter(row => row.botId && unavailable.has(row.botId));
          if (rows.length) kept.set(reply, rows);
        }
        return { scope, map: mergeChipMaps([map, kept]) };
      });
      return current ?? null;
    } catch { return undefined; }
  }, [ids, botId, threadId, scope, sequence]);
  const reload = useCallback(() => { void read(); }, [read]);
  useEffect(() => {
    sequence.live = true;
    const invalidate = () => {
      ++sequence.current;
      setShown({ scope, map: empty });
      reload();
    };
    const remembered = (event: Event) => {
      const parsed = rememberedItemFromFrame((event as CustomEvent).detail);
      if (!parsed) return;
      if (botId) {
        if (parsed.botId !== botId || parsed.threadId !== threadId) return;
      } else if (!roomFrameAccepted(parsed, ids, threadId)) return;
      reload();
    };
    window.addEventListener(REMEMBERED_EVENT, remembered);
    window.addEventListener("murage:memory-forgotten", invalidate);
    window.addEventListener("focus", reload);
    return () => {
      sequence.live = false;
      ++sequence.current;
      window.removeEventListener(REMEMBERED_EVENT, remembered);
      window.removeEventListener("murage:memory-forgotten", invalidate);
      window.removeEventListener("focus", reload);
    };
  }, [ids, scope, botId, threadId, reload, sequence]);
  useEffect(() => { if (!busy) reload(); }, [busy, reload]);
  const handlers = useMemo(() => botId ? chipHandlers(api, botId) : roomChipHandlers(api, ids[0] ?? ""), [botId, ids]);
  return { scope, botId, speakers, latest, byReply: shown.scope === scope ? shown.map : empty, handlers, reload, readBack: read };
}
