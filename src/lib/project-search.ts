// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// "Search this project" (1.0.26 D10d, prototype searchPop): one box in the
// project header finds the project's threads by title, their messages through
// the existing message search limited to this project's channel (the chats view,
// so a forgotten line is never a hit), the project's memories through the
// memory list's own query, and the names of the files in the project folder
// (never their contents). It adds no index.
import { useMemoryRows } from "./memory-rows";
import { useEffect } from "react";
import { api, type Group } from "@/state/store";
import type { MemoryListRow } from "../../shared/memory";

export type ProjectSearchHit =
  | { kind: "thread"; threadId: string; label: string }
  | { kind: "message"; threadId: string; label: string; thread: string }
  | { kind: "memory"; id: string; label: string }
  | { kind: "file"; path: string; label: string; folder: string };

/** The message search needs three characters, as the chats view does. */
export const MESSAGE_QUERY_MIN = 3;
const LIMIT = 12;
const KEEP = 4;

type Audience = { id: string; kind: string; ownerKey?: string };
type Hit = { threadId: string; messageId: string; snippet?: string };

export function useProjectSearch(group: Group, query: string): ProjectSearchHit[] | null {
  const [hits, setHits] = useMemoryRows<ProjectSearchHit[] | null>(null);
  const q = query.trim();
  useEffect(() => {
    if (!q) { setHits(null); return; }
    let live = true;
    const lower = q.toLowerCase();
    const tasks = group.tasks ?? [];
    const titleOf = (threadId: string) => tasks.find((task) => task.threadId === threadId)?.title ?? group.name;
    const threads: ProjectSearchHit[] = tasks.filter((task) => task.title.toLowerCase().includes(lower)).map((task) => ({ kind: "thread", threadId: task.threadId, label: task.title }));
    setHits(threads);
    const messages = async (): Promise<ProjectSearchHit[]> => {
      if (q.length < MESSAGE_QUERY_MIN) return [];
      const page = await api(`/api/search?view=chats&q=${encodeURIComponent(q)}&group=${encodeURIComponent(group.id)}&limit=${LIMIT}`) as { hits?: Hit[] };
      // The channel filter also answers the members' own desk threads; only this project's threads are its hits.
      const own = new Set([group.threadId, ...tasks.map((task) => task.threadId)]);
      return (page.hits ?? []).filter((hit) => own.has(hit.threadId)).map((hit) => ({ kind: "message", threadId: hit.threadId, label: hit.snippet ?? "", thread: titleOf(hit.threadId) }));
    };
    const memories = async (): Promise<ProjectSearchHit[]> => {
      const status = await api("/api/memory/status") as { scopes?: Audience[] };
      const scope = (status.scopes ?? []).find((item) => item.kind === "room" && item.ownerKey === group.id);
      if (!scope) return [];
      const listed = await api("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "list", scopeId: scope.id, state: "active", query: q }) }) as { records?: MemoryListRow[] };
      return (listed.records ?? []).map((record) => ({ kind: "memory", id: record.id, label: record.text }));
    };
    const files = async (): Promise<ProjectSearchHit[]> => {
      const listed = await api(`/api/groups/${encodeURIComponent(group.id)}/project/files?q=${encodeURIComponent(q)}`) as { files?: string[] };
      return (listed.files ?? []).map((path) => ({ kind: "file", path, label: path.split("/").pop() ?? path, folder: path.split("/").slice(0, -1).join("/") }));
    };
    // A failed half leaves the other halves standing; each only ever lands for the query that asked.
    void Promise.all([messages().catch(() => []), memories().catch(() => []), files().catch(() => [])]).then(([found, remembered, named]) => {
      // One cap for the box, but threads and messages never push out every memory and file: each has up to KEEP places
      // held for it, and any room the others leave goes to memories, then files.
      const shown = [...threads, ...found].slice(0, LIMIT - Math.min(remembered.length, KEEP) - Math.min(named.length, KEEP));
      const memories = remembered.slice(0, LIMIT - shown.length - Math.min(named.length, KEEP));
      if (live) setHits([...shown, ...memories, ...named.slice(0, LIMIT - shown.length - memories.length)]);
    });
    return () => { live = false; };
  }, [group.id, group.name, group.threadId, group.tasks, q, setHits]);
  return hits;
}
