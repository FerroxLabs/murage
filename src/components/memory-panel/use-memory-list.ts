// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The memory panel's list: what is asked for, what came back, and nothing else. A newer question ends the one before it, so an answer
// that arrives late never replaces a newer one, and rows of another bot are gone before the next answer is asked for.
import { useCallback, useEffect, useRef } from "react";
import { useMemoryRows } from "@/lib/memory-rows";
import { api } from "@/state/store";
import { isGrouped, isPlainKind, NOTE_KINDS, panelListAction, type PanelFilters } from "@/lib/memory-panel";
import type { MemoryListRow } from "../../../shared/memory";

export interface ListAnswer { records: MemoryListRow[]; nextCursor?: string; scopeIds?: string[] | null; searchNotice?: string; matchCountLabel?: string; preparing?: boolean }
/** Why a plain list has nothing: working notes are hidden, something else is hidden, nothing is kept at all, or the question failed. */
export type EmptyPlain = "notes" | "other" | "nothing" | "unknown";
export interface PanelList {
  filters: PanelFilters; history?: string[]; rows: MemoryListRow[]; cursor?: string; notice?: string; count?: string; preparing?: boolean;
  empty?: EmptyPlain; notesHidden?: boolean; scopeIds: string[] | null;
  phase: "loading" | "ready" | "failed" | "refused"; error?: unknown; more: "idle" | "loading" | "failed";
}
const ask = (action: Record<string, unknown>, signal?: AbortSignal) => api("/api/memory/action", { method: "POST", body: JSON.stringify(action), signal });
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
/** The caller may not read memory here: nothing of it stays on screen. A choice the server knows but refuses (a scope that is no longer this bot's) is not that. */
export const refusedHere = (error: unknown) => (statusOf(error) === 403 || statusOf(error) === 404) && !/^MEMORY_(SCOPE|SKILL)/.test(error instanceof Error ? error.message : "");
const key = (row: MemoryListRow) => `${row.id}:${row.version}`;
const joined = (before: MemoryListRow[], next: MemoryListRow[]) => { const have = new Set(before.map(key)); return [...before, ...next.filter(row => !have.has(key(row)))]; };
/** A page with nothing but pinned ones (or nothing at all: the pinned page of a bot without pins) is followed at once, at most this often. */
const FOLLOW = 4;

export function useMemoryList(botId: string | undefined, threadId: string | undefined, first: PanelFilters, enabled: boolean) {
  const blank = (filters: PanelFilters): PanelList => ({ filters, rows: [], scopeIds: null, phase: "loading", more: "idle" });
  const [list, setList] = useMemoryRows<PanelList>(() => blank(first));
  const chosen = useRef(first);
  const current = useRef(list); current.current = list;
  const flight = useRef<AbortController | null>(null);

  const page = useCallback(async (filters: PanelFilters, from: string | undefined, signal: AbortSignal): Promise<ListAnswer> => {
    const answer = await ask(panelListAction(filters, botId, threadId, from), signal) as ListAnswer;
    let rows = answer.records, next = answer.nextCursor, last = answer;
    const short = () => isGrouped(filters) ? rows.every(row => row.ownerPinned) : !rows.length;
    for (let turn = 0; next && short() && turn < FOLLOW; turn++) {
      last = await ask(panelListAction(filters, botId, threadId, next), signal) as ListAnswer;
      rows = joined(rows, last.records); next = last.nextCursor;
    }
    return { ...answer, records: rows, nextCursor: next, searchNotice: last.searchNotice ?? answer.searchNotice };
  }, [botId, threadId]);

  const load = useCallback(async (filters: PanelFilters, delay = 0, history: string[] = []) => {
    chosen.current = filters;
    flight.current?.abort();
    const mine = flight.current = new AbortController(), live = () => flight.current === mine;
    setList(before => ({ ...blank(filters), scopeIds: before.scopeIds }));
    if (delay) {
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!live()) return;
    }
    try {
      const answer = await page(filters, history.at(-1), mine.signal);
      if (!live()) return;
      const query = filters.query.trim(), plain = !filters.details && !filters.view && !query && !filters.state;
      const next: PanelList = {
        filters, history, rows: answer.records, cursor: answer.nextCursor, notice: answer.searchNotice, preparing: answer.preparing, phase: "ready", more: "idle",
        count: query ? answer.matchCountLabel : undefined,
        scopeIds: filters.from ? current.current.scopeIds : answer.scopeIds ?? null,
      };
      setList(next);
      if (!plain || answer.preparing) return;
      if (answer.records.length) {
        const notes = await ask({ ...panelListAction(filters, botId, threadId), pinnedFirst: undefined, kinds: NOTE_KINDS }, mine.signal).catch(() => null) as ListAnswer | null;
        if (live() && notes?.records.length) setList(before => ({ ...before, notesHidden: true }));
        return;
      }
      if (answer.nextCursor) return;
      const empty = await ask(panelListAction({ ...filters, details: true }, botId, threadId), mine.signal).then((all: ListAnswer): EmptyPlain =>
        all.preparing ? "unknown" : all.records.some(row => !isPlainKind(row.kind)) ? "notes" : all.records.length || all.nextCursor || filters.from ? "other" : "nothing", (): EmptyPlain => "unknown");
      if (live()) setList(before => ({ ...before, empty }));
    } catch (error) {
      if (!live()) return;
      if (history.length && /INVALID_MEMORY_CURSOR/.test(error instanceof Error ? error.message : "")) { void load(filters); return; }
      setList({ ...blank(filters), phase: refusedHere(error) ? "refused" : "failed", error });
    }
  }, [botId, page, threadId, setList]);

  const more = useCallback(async () => {
    const at = current.current, mine = flight.current;
    if (!at.cursor || at.more === "loading" || !mine || mine.signal.aborted) return;
    setList(before => ({ ...before, more: "loading" }));
    try {
      const answer = await page(at.filters, at.cursor, mine.signal);
      if (flight.current === mine) setList(before => ({ ...before, preparing: answer.preparing,
        empty: !before.rows.length && !answer.records.length && !answer.nextCursor ? "unknown" : before.empty, rows: joined(before.rows, answer.records), cursor: answer.nextCursor, notice: answer.searchNotice ?? before.notice, more: "idle" }));
    } catch (error) {
      if (flight.current !== mine) return;
      // the order changed under the page (the index was put in order again): start from the newest
      if (/INVALID_MEMORY_CURSOR/.test(error instanceof Error ? error.message : "")) { void load(at.filters); return; }
      setList(before => refusedHere(error) ? { ...blank(at.filters), phase: "refused", error } : { ...before, more: "failed" });
    }
  }, [load, page]);

  useEffect(() => {
    if (!enabled) return;
    void load(chosen.current);
    return () => { flight.current?.abort(); flight.current = null; };
    // a new bot or chat starts again from the first question
  }, [load, enabled]);
  const reload = useCallback(() => void load(current.current.filters), [load]);
  return { list, load, more, reload };
}
