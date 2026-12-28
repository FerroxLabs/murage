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
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { rescueNotice } from "@/lib/memory-notes";
import { errorSentence } from "@/lib/memory-review";
import type { MemoryListRow } from "../../shared/memory";

type Audience = { id: string; kind: string; ownerKey?: string };
export type ProjectMemories = {
  records: MemoryListRow[] | null; error: string | null; busy: boolean;
  reload: () => Promise<void>;
  add: (text: string) => Promise<boolean>;
  edit: (record: MemoryListRow, text: string) => Promise<boolean>;
  forget: (record: MemoryListRow) => Promise<boolean>;
};

const NOTEBOOK_LEFT = /MEMORY_NOTEBOOK_NOT_CLEANED/;
const message = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  // The memory is gone, only a notebook is left to clean: the Memory page's own sentence, not the server's code.
  return NOTEBOOK_LEFT.test(text) ? errorSentence(error) : text;
};
// The server refuses a project Add it cannot keep in this project (closed, or memory kept elsewhere): say so in words.
const refusedAdd = (error: unknown) => /MEMORY_SCOPE_DENIED/.test(message(error)) ? t("projects.settings.memoryRefused") : message(error);

export function useProjectMemories(groupId: string, query = "", enabled = true): ProjectMemories {
  const [records, setRecords] = useState<MemoryListRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const latest = useRef(0);
  const scopeId = useRef<string | null>(null);
  const reload = useCallback(async () => {
    // Search reloads on every keystroke: only the newest request may land.
    const ticket = ++latest.current;
    const current = () => alive.current && ticket === latest.current;
    setError(null);
    try {
      const status = await api("/api/memory/status") as { scopes?: Audience[] };
      const scope = (status.scopes ?? []).find((item) => item.kind === "room" && item.ownerKey === groupId);
      if (current()) scopeId.current = scope?.id ?? null;
      if (!scope) { if (current()) setRecords([]); return; }
      const listed = await api("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "list", scopeId: scope.id, state: "active", ...(query.trim() ? { query: query.trim() } : {}) }) }) as { records?: MemoryListRow[] };
      if (current()) setRecords(listed.records ?? []);
    } catch (caught) {
      if (current()) { setRecords((current) => current ?? []); setError(message(caught)); }
    }
  }, [groupId, query]);
  useEffect(() => { if (enabled) void reload(); }, [enabled, reload]);
  const run = useCallback(async (body: object, words: (error: unknown) => string = message) => {
    setBusy(true); setError(null);
    try {
      const answer = await api("/api/memory/action", { method: "POST", body: JSON.stringify(body) });
      await reload();
      const notice = rescueNotice(answer);
      if (notice && alive.current) setError(notice);
      return !notice;
    }
    catch (caught) {
      // Forgotten all the same: the list may not go on showing it beside the sentence that says so.
      if (NOTEBOOK_LEFT.test(caught instanceof Error ? caught.message : "")) await reload();
      if (alive.current) setError(words(caught));
      return false;
    }
    finally { if (alive.current) setBusy(false); }
  }, [reload]);
  const edit = useCallback((record: MemoryListRow, text: string) => run({ action: "correct", id: record.id, version: record.version, text }), [run]);
  // One action id per press: the server answers a repeat of it with the same item, never a second one.
  const add = useCallback((text: string) => {
    if (!scopeId.current) { setError(t("projects.settings.memoryNotReady")); return Promise.resolve(false); }
    return run({ action: "remember", actionId: `project-${crypto.randomUUID()}`, text, scopeId: scopeId.current }, refusedAdd);
  }, [run]);
  const forget = useCallback((record: MemoryListRow) => run({ action: "forget", kind: "record", id: record.id, revision: record.version }), [run]);
  return { records, error, busy, reload, add, edit, forget };
}

/** Where a memory came from, in the words the project page uses ("Sable, in Main"). */
export function memorySource(record: MemoryListRow, you: string): string {
  const who = record.assertion === "owner-statement" ? you : record.bot?.name ?? null;
  const where = record.chat?.name ?? null;
  return [who, where].filter(Boolean).join(", in ");
}
