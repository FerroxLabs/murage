// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "From this chat" in the Files panel: the files the bot made or changed in this chat that are still in its folder, from the saved
// copies the app already keeps of them (GET /api/artifacts) and the folder's own listing. Nothing is guessed: a file with no such
// record is only in the folder's list, and size and date always come from the folder.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiCall } from "@/lib/files-view";
import { probeWorkspaceRevision, fileName, tabKey } from "@/lib/workspace-pane";
import type { Artifact, ArtifactPage } from "../../shared/artifacts";
import type { WorkspaceEntry, WorkspaceScopeRef } from "../../shared/workspace-files";

/** Rows of the group; the rest are in the folder's list and under Older versions. */
export const CHAT_FILES_SHOWN = 5;
/** How long a file nobody opened here counts as new. */
export const NEW_FOR_MS = 24 * 60 * 60_000;

export interface ChatFile { entry: WorkspaceEntry; /** A readable name, only where the app has one that still fits the file. */ name?: string; mark?: "new" | "changed" }
export interface Made { relativePath: string; name?: string; first: number; last: number }

/** The bot's own saved copies, one line per file, latest first. A version the person saved has no run and no producer. */
export function madeInChat(items: readonly Artifact[]): Made[] {
  const made = new Map<string, Made>();
  for (const item of items) {
    if (!item.runId && !item.producer) continue;
    if (item.sourceState === "missing" || item.sourceState === "unavailable") continue;
    const known = made.get(item.relativePath), file = fileName(item.relativePath);
    // Only the newest copy may name the file, and only while the file is still that copy.
    const name = !known && item.sourceState === "current" && item.name !== file && item.name !== file.replace(/\.[^.]+$/, "") ? item.name : known?.name;
    made.set(item.relativePath, { relativePath: item.relativePath, ...(name ? { name } : {}), first: Math.min(known?.first ?? item.createdAt, item.createdAt), last: Math.max(known?.last ?? 0, item.createdAt) });
  }
  return [...made.values()].sort((a, b) => b.last - a.last);
}

/** New: made within a day and not opened here. Changed: changed within a day and since it was last opened here. */
export function chatFileMark(made: Made, modifiedAt: number, openedAt: number | undefined, now: number): ChatFile["mark"] {
  if (now - Math.max(modifiedAt, made.last) > NEW_FOR_MS || (openedAt !== undefined && openedAt >= modifiedAt)) return undefined;
  return openedAt === undefined && now - made.first <= NEW_FOR_MS ? "new" : "changed";
}

const OPENED_KEY = "murage-files-opened", OPENED_MAX = 300;
/** When each file was last opened in this window's panel. Per browser, a convenience only: without it more files say New. */
function readOpened(): Record<string, number> {
  try { const value = JSON.parse(window.localStorage.getItem(OPENED_KEY) ?? "{}") as unknown; return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, number> : {}; } catch { return {}; }
}
export function markOpened(scope: WorkspaceScopeRef, relativePath: string, now = Date.now()): void {
  try { window.localStorage.setItem(OPENED_KEY, JSON.stringify(Object.fromEntries([...Object.entries(readOpened()).filter(([key]) => key !== tabKey({ scope, relativePath })), [tabKey({ scope, relativePath }), now]].slice(-OPENED_MAX)))); } catch { /* storage blocked */ }
}

/** The group's rows. Asked when the list opens, when `stamp` changes and every `everyMs` while it shows. */
export function useChatFiles(scope: WorkspaceScopeRef | null, api: ApiCall, showing: boolean, stamp: string, everyMs: number): { files: ChatFile[]; opened: (relativePath: string) => void } {
  const key = scope ? `${scope.botId}\n${scope.threadId}` : "";
  const [state, setState] = useState<{ key: string; files: ChatFile[] }>({ key: "", files: [] });
  const again = useRef<(signal: AbortSignal) => Promise<void>>(async () => {});
  again.current = async signal => {
    if (!scope) return;
    try {
      const page = await api(`/api/artifacts?${new URLSearchParams({ botId: scope.botId, threadId: scope.threadId, pageSize: "50" })}`, { signal }) as Partial<ArtifactPage>;
      const files: ChatFile[] = [], opened = readOpened(), now = Date.now();
      for (const made of madeInChat(Array.isArray(page.items) ? page.items : []).slice(0, CHAT_FILES_SHOWN)) {
        const found = await probeWorkspaceRevision(api, scope, made.relativePath, signal);
        if (found.state !== "found" || found.entry.kind !== "file" || found.entry.state !== "local") continue;
        const modifiedAt = found.entry.modifiedAt ?? made.last, mark = chatFileMark(made, modifiedAt, opened[tabKey({ scope, relativePath: made.relativePath })], now);
        files.push({ entry: found.entry, ...(made.name ? { name: made.name } : {}), ...(mark ? { mark } : {}) });
      }
      if (!signal.aborted) setState(previous => (previous.key === key && JSON.stringify(previous.files) === JSON.stringify(files) ? previous : { key, files }));
    } catch { /* no answer: the folder's own list says everything it can */ }
  };
  useEffect(() => {
    if (!showing || !key) return;
    const controller = new AbortController();
    void again.current(controller.signal);
    const timer = setInterval(() => { void again.current(controller.signal); }, everyMs);
    return () => { controller.abort(); clearInterval(timer); };
  }, [key, showing, stamp, everyMs]);
  const opened = useCallback((relativePath: string) => setState(previous => ({ ...previous, files: previous.files.map(file => (file.entry.relativePath === relativePath ? { entry: file.entry, ...(file.name ? { name: file.name } : {}) } : file)) })), []);
  // Another chat's rows never show while this one's are asked for.
  return { files: state.key === key ? state.files : [], opened };
}
