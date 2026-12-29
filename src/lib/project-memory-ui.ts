// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The project's memories, as the project page shows them (1.0.26 D4 revised):
// Murage's own memory, scoped to the project partition. The partition is the
// room scope of the project's channel (server/memory/policy.ts maps a project
// partition to the room scope of its groupId), so this reads and changes it
// through the existing memory routes and adds no storage of its own. Add is
// the owner action remember with the partition's scopeId (P16): the server
// keeps it only for a live project of the owner's and refuses anything else.
import { useCallback, useEffect, useRef, useState } from "react";
import { editConflict, forgotten, memoryChanged, recordTarget, useMemoryRows } from "./memory-rows";
import { useMemoryRefresh } from "./use-memory-waiting";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { rescueNotice } from "@/lib/memory-notes";
import { errorSentence } from "@/lib/memory-review";
import type { MemoryListRow } from "../../shared/memory";

type Audience = { id: string; kind: string; ownerKey?: string };
export type RoomMemoryAnswer = { records?: unknown[]; preparing?: boolean; searchNotice?: string };
/** What to say in place of an empty list the server has not put in order yet; null when the list is the answer. */
export const preparingLine = (answer: RoomMemoryAnswer): string | null =>
  answer.preparing && !answer.records?.length ? answer.searchNotice ?? "" : null;

const NOTEBOOK_LEFT = /MEMORY_NOTEBOOK_NOT_CLEANED/;
const message = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  // The memory is gone, only a notebook is left to clean: the Memory page's own sentence, not the server's code.
  return NOTEBOOK_LEFT.test(text) ? errorSentence(error) : text;
};
// The server refuses a project Add it cannot keep in this project (closed, or memory kept elsewhere): say so in words.
const refusedAdd = (error: unknown) => /MEMORY_SCOPE_DENIED/.test(message(error)) ? t("projects.settings.memoryRefused") : message(error);

export type ProjectMemories = ReturnType<typeof useProjectMemories>;

export function useProjectMemories(groupId: string, query = "", enabled = true) {
  const [page, setPage] = useMemoryRows<{ groupId: string; records: MemoryListRow[]; preparing: string | null; scopeId?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const [revision] = useMemoryRefresh(enabled);
  const reload = useCallback(async () => {
    const ticket = ++latest.current;
    setReadError(null); setLoading(true);
    try {
      const status = await api("/api/memory/status") as { scopes?: Audience[] };
      const scopeId = status.scopes?.find(item => item.kind === "room" && item.ownerKey === groupId)?.id;
      if (ticket !== latest.current) return null;
      const listed = scopeId ? await api("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "list", scopeId, state: "active", ...(query.trim() ? { query: query.trim() } : {}) }) }) as { records?: MemoryListRow[]; preparing?: boolean; searchNotice?: string } : { records: [] };
      if (ticket !== latest.current) return null;
      const records = listed.records ?? [];
      setPage({ groupId, scopeId, records, preparing: preparingLine(listed) });
      return records;
    } catch (caught) {
      if (ticket === latest.current) {
        const status = (caught as { status?: number } | null)?.status;
        if (status === 403 || status === 404) setPage(null);
        setReadError(message(caught));
      }
      return null;
    } finally { if (ticket === latest.current) setLoading(false); }
  }, [groupId, query, setPage]);
  useEffect(() => { if (enabled) void reload(); return () => { latest.current++; }; }, [enabled, reload, revision]);
  const shown = page?.groupId === groupId ? page : null;
  const scopeId = shown?.scopeId;
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const currentReload = useRef(reload); currentReload.current = reload;
  const run = useCallback(async (body: { action: string; id?: string; text?: string; [key: string]: unknown }, words: (error: unknown) => string = message) => {
    setBusy(true); setError(null);
    try {
      const answer = await api("/api/memory/action", { method: "POST", body: JSON.stringify(body) });
      if (body.action === "forget" && body.id) forgotten(body.id);
      else await currentReload.current();
      const notice = rescueNotice(answer);
      if (notice && alive.current) setError(notice);
      return !notice;
    }
    catch (caught) {
      if (body.action === "correct" ? editConflict(caught) : memoryChanged(caught)) {
        const fresh = await currentReload.current();
        if (body.action === "correct" && fresh?.some(row => row.id === body.id && row.version !== body.version)) return "conflict" as const;
        if (fresh && alive.current) setError(t("learningScreen.error.changed"));
        return false;
      }
      if (body.action === "forget") {
        const notebook = NOTEBOOK_LEFT.test(caught instanceof Error ? caught.message : "");
        forgotten(notebook && body.id ? body.id : [], notebook);
      }
      if (alive.current) setError(words(caught));
      return false;
    }
    finally { if (alive.current) setBusy(false); }
  }, []);
  const edit = (id: string, version: number, text: string) => run({ action: "correct", id, version, text });
  // One action id per press: the server answers a repeat of it with the same item, never a second one.
  const add = useCallback((text: string) => {
    if (!scopeId) { setError(t("projects.settings.memoryNotReady")); return Promise.resolve(false); }
    return run({ action: "remember", actionId: `project-${crypto.randomUUID()}`, text, scopeId }, refusedAdd);
  }, [run, scopeId]);
  const forget = useCallback((record: MemoryListRow) => run({ action: "forget", ...recordTarget(record) }), [run]);
  return { groupId, records: loading ? null : shown?.records ?? null, preparing: shown?.preparing ?? null,
    scopeId, error: [error, readError].filter(Boolean).join(" ") || null, busy, reload: async () => { await reload(); }, add, edit, forget };
}

/** Where a memory came from, in the words the project page uses ("Sable, in Main"). */
export function memorySource(record: MemoryListRow, you: string): string {
  const who = record.assertion === "owner-statement" ? you : record.bot?.name ?? null;
  const where = record.chat?.name ?? null;
  return [who, where].filter(Boolean).join(", in ");
}
