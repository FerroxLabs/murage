// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which memory store answers, and what the new one holds (design memory-files-2, 2.10). The status does not say it yet, so the question for
// saved notes is asked once per open: a server with the new store off refuses it, and a 409 MEMORY_MOVED_TO_CORE on any action says it is on.
import { useCallback, useLayoutEffect, useRef } from "react";
import { useMemoryRows } from "@/lib/memory-rows";
import { api } from "@/state/store";
import { coreSwitchedOff, listNotes, type CoreNote, type HeldSave } from "@/lib/memory-notes";
import { errorText } from "./ask-memory";

const PAGE = 50;
export const movedToCore = (cause: unknown) => /MEMORY_MOVED_TO_CORE/.test(errorText(cause)) || (cause as { body?: { code?: unknown } } | null)?.body?.code === "MEMORY_MOVED_TO_CORE";
export interface SavedNotes {
  /** true: the new store; false: today's; undefined: not known (yet). */
  core?: boolean;
  notes: CoreNote[]; before?: number; held: HeldSave[]; failed: boolean; busy: boolean;
}
const NONE: SavedNotes = { notes: [], held: [], failed: false, busy: false };

export function useSavedNotes(botId: string | undefined, enabled: boolean, token: number) {
  const [saved, setSaved] = useMemoryRows<SavedNotes>(NONE);
  const turn = useRef(0), core = useRef<boolean | undefined>(undefined);
  const load = useCallback(async () => {
    const mine = ++turn.current;
    setSaved({ ...NONE, core: core.current, busy: true });
    try {
      const page = await listNotes(api, { ...(botId ? { botId } : {}), limit: PAGE });
      if (mine !== turn.current) return;
      core.current = true;
      setSaved({ core: true, notes: page.notes, before: page.before, held: page.waiting, failed: false, busy: false });
    } catch (cause) {
      if (mine !== turn.current) return;
      if (coreSwitchedOff(cause)) { core.current = false; setSaved({ ...NONE, core: false }); }
      else setSaved(before => ({ ...before, core: core.current, failed: true, busy: false }));
    }
  }, [botId, setSaved]);

  // once today's store has said so there is nothing more to ask; the new one is read again whenever something changed
  useLayoutEffect(() => { if (enabled && core.current !== false) void load(); return () => { turn.current++; }; }, [enabled, load, token]);
  const more = async () => {
    if (saved.before === undefined || saved.busy) return;
    const mine = turn.current;
    setSaved(now => ({ ...now, busy: true }));
    try {
      const page = await listNotes(api, { ...(botId ? { botId } : {}), before: saved.before, limit: PAGE });
      if (mine === turn.current) setSaved(now => ({ ...now, notes: [...now.notes, ...page.notes.filter(note => !now.notes.some(have => have.noteId === note.noteId))], before: page.before, failed: false, busy: false }));
    } catch { if (mine === turn.current) setSaved(now => ({ ...now, failed: true, busy: false })); }
  };
  /** An action was refused because the new store is on: from now on the panel knows it. */
  const moved = useCallback(() => { if (core.current === true) return; core.current = true; setSaved(now => ({ ...now, core: true })); void load(); }, [load]);
  return { saved: core.current === false ? { ...NONE, core: false } : saved, more, reload: load, moved };
}
