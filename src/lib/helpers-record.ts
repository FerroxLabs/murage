// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";

const key = "murage.tips";
const schema = z.object({
  level: z.enum(["on", "off"]),
  firstDay: z.number().int(),
  shown: z.array(z.object({ id: z.string(), day: z.number().int() })),
  closed: z.array(z.string()),
  pressed: z.array(z.string()),
});
export type HelperRecord = z.infer<typeof schema>;

// Count local dates across clock changes, including 23- and 25-hour days.
export function localDay(now: number) {
  const d = new Date(now);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
}

function read() {
  try { return localStorage.getItem(key); } catch { return ""; }
}

function parse(raw: string | null): HelperRecord {
  if (raw) {
    try {
      const record = schema.parse(JSON.parse(raw));
      const id = (value: string) => value === "fw-phone" || value === "ph-pair" ? "ph-get-app" : value;
      return { ...record, shown: record.shown.map(item => ({ ...item, id: id(item.id) })), closed: record.closed.map(id), pressed: record.pressed.map(id) };
    } catch { /* unreadable history cannot grant another show */ }
  }
  return { level: raw === null ? "on" : "off", firstDay: localDay(Date.now()), shown: [], closed: [], pressed: [] };
}

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}

export function useHelpersRecord() {
  const raw = useSyncExternalStore(subscribe, read, () => null);
  useEffect(() => {
    if (raw === null && read() === null) changeHelpers(r => r);
  }, [raw]);
  return useMemo(() => parse(raw), [raw]);
}

export function changeHelpers(change: (r: HelperRecord) => HelperRecord | null) {
  const next = change(parse(read()));
  if (!next) return false;
  try { localStorage.setItem(key, JSON.stringify(next)); } catch { return false; }
  for (const listener of listeners) listener();
  return true;
}
