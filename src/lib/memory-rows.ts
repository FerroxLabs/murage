// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, useContext, useCallback, useState, useSyncExternalStore, type SetStateAction } from "react";

// Lists, inspections and excerpts have different audiences. A Forget can also remove
// derived records with unrelated ids, so retire every projection in one operation.
let rows = new WeakMap<object, unknown>();
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
const publish = () => listeners.forEach(notify => notify());
let change = { ids: new Set<string>(), notebook: false };
export const memoryRevision = () => change;
export const useMemoryRevision = () => useSyncExternalStore(subscribe, memoryRevision, memoryRevision);

export function forgotten(ids: string | string[], notebook = false) {
  change = { ids: new Set(typeof ids === "string" ? [ids] : ids), notebook };
  rows = new WeakMap();
  publish();
  return change;
}

export function useMemoryRows<T>(initial: T | (() => T)) {
  const revision = useMemoryRevision();
  const [empty] = useState(initial);
  const [key] = useState(() => ({}));
  const read = () => rows.has(key) ? rows.get(key) as T : empty;
  const value = useSyncExternalStore(subscribe, read, read);
  // A response belongs to the revision that requested it, including after an unmount.
  const write = useCallback((next: SetStateAction<T>, from = revision) => {
    if (from !== change) return;
    rows.set(key, typeof next === "function" ? (next as (previous: T) => T)(read()) : next);
    publish();
  }, [key, revision]);
  return [value, write, revision] as const;
}

type Words = { version: number; text: string };
export type MemoryDraft = Words & { original: string; conflict?: boolean };

export const startDraft = ({ version, text }: Words): MemoryDraft => ({ version, text, original: text });

export function shownDraft<T extends MemoryDraft>(draft: T, current: Words): T {
  if (draft.text === draft.original) return { ...draft, ...startDraft(current), conflict: false };
  return draft;
}

type Edits = { drafts: ReadonlyMap<string, MemoryDraft>; kept: { id: string; text: string }[] };
const empty: Edits = { drafts: new Map(), kept: [] };
export const MemoryDrafts = createContext<Map<string, Edits> | null>(null);

// The window owns typed words. Lists and inspections still have to be read again.
export function useMemoryDrafts<T extends MemoryDraft = MemoryDraft>(scope: string) {
  const session = useContext(MemoryDrafts);
  const [store] = useState(() => session ?? new Map<string, Edits>());
  const read = () => store.get(scope) ?? empty;
  const { drafts, kept } = useSyncExternalStore(subscribe, read, read);
  const update = (next: Edits) => {
    if (next.drafts.size || next.kept.length) store.set(scope, next);
    else store.delete(scope);
    publish();
  };
  const write = (id: string, value?: T, expected = drafts.get(id)) => {
    const current = read();
    // A late save must not clear a newer correction to the same item.
    if (current.drafts.get(id) !== expected) return;
    const next = new Map(current.drafts);
    if (value === undefined) next.delete(id);
    else next.set(id, value);
    update({ ...current, drafts: next });
  };
  const copies = (id: string) => ({
    texts: kept.filter(copy => copy.id === id).map(copy => copy.text),
    keep: (text: string) => {
      if (!kept.some(copy => copy.id === id && copy.text === text)) update({ drafts, kept: [{ id, text }, ...kept] });
    },
    discard: (text: string) => update({ drafts, kept: kept.filter(copy => copy.id !== id || copy.text !== text) }),
  });
  return [drafts as ReadonlyMap<string, T>, write, copies] as const;
}

export const memoryChanged = (error: unknown) => error instanceof Error &&
  /MEMORY_CHANGED|MEMORY_VERSION_CONFLICT|This memory changed\./.test(error.message);

// Forget can retire the opening version before the server checks the current version.
export const editConflict = (error: unknown) => memoryChanged(error) ||
  error instanceof Error && error.message.includes("MEMORY_NOT_FOUND");

export function recordTarget({ id, version }: { id: string; version: number }) {
  return { kind: "record", id, revision: version, expectedHead: { state: "record", recordId: id, version } };
}
