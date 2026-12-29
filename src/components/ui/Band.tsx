// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, useCallback, useContext, useId, useLayoutEffect, useState, type ComponentType, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { isMacInset, windowDragProps } from "@/hooks/use-window-drag";
import { t } from "@/lib/i18n";
import { Button, IconButton } from "./Button";

const order = ["server", "cloud", "remote", "offline", "owner", "flux", "apps", "update", "memory", "deletion"] as const;
type Priority = typeof order[number];
type Entry = { id: string; priority: Priority };
const Queue = createContext<{
  host: HTMLDivElement | null;
  setHost: (host: HTMLDivElement | null) => void;
  join: (entry: Entry) => () => void;
  entries: Entry[];
  expanded: boolean;
  toggle: () => void;
} | null>(null);

// The sources keep listening in their original views, including chat and the updater outside the terms gate.
export function BandProvider({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [expanded, setExpanded] = useState(false);
  const join = useCallback((entry: Entry) => {
    setEntries(list => [...list, entry].sort((a, b) => order.indexOf(a.priority) - order.indexOf(b.priority)));
    return () => setEntries(list => list.filter(item => item.id !== entry.id));
  }, []);
  const first = entries[0]?.id;
  useLayoutEffect(() => {
    if (host) host.scrollTop = 0;
    setExpanded(false);
  }, [host, first]);
  useLayoutEffect(() => { if (entries.length < 2) setExpanded(false); }, [entries.length]);
  return <Queue.Provider value={{ host, setHost, join, entries, expanded, toggle: () => setExpanded(open => !open) }}>{children}</Queue.Provider>;
}

export function BandOutlet() {
  const queue = useContext(Queue);
  return <div ref={queue?.setHost} className="flex max-h-[45dvh] shrink-0 flex-col overflow-y-auto overscroll-contain empty:hidden" />;
}

export function useBandOutlet() {
  return !!useContext(Queue)?.host;
}

interface BandProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  priority?: Priority;
  tone?: "warn" | "bad";
  icon: ComponentType<{ size: number; className: string }>;
  spin?: boolean;
  title: ReactNode;
  text?: ReactNode;
  action?: ReactNode;
  later?: ReactNode;
  onClose?: () => void;
  macInset?: boolean;
}

export function Band({ priority, tone, icon: Icon, spin, title, text, action, later, onClose, macInset, ...attrs }: BandProps) {
  const id = useId();
  const queue = useContext(Queue);
  const join = queue?.join;
  useLayoutEffect(() => priority && join?.({ id, priority }), [id, priority, join]);
  const slot = priority && queue?.host ? queue : null;
  const rank = slot?.entries.findIndex(item => item.id === id) ?? 0;
  if (rank < 0 || (rank > 0 && !slot?.expanded)) return null;
  const more = rank === 0 && slot && slot.entries.length > 1;
  const inset = slot ? rank === 0 && isMacInset() : macInset;
  const line = (
    <div role={tone === "bad" ? "alert" : "status"} aria-live={tone === "bad" ? "assertive" : "polite"} {...windowDragProps(!!inset)} {...attrs} style={{ order: rank, paddingTop: rank === 0 ? "max(4px, env(safe-area-inset-top))" : undefined }}
      className="flex min-h-9 shrink-0 flex-wrap items-center justify-center gap-x-2.5 gap-y-2 border-b border-[var(--lk-line)] bg-panel px-4 py-1 text-[12.5px] leading-[18px] text-ink max-[760px]:justify-start max-[760px]:py-2 [&_.lk-btn]:max-w-full [&_.lk-btn]:whitespace-normal min-[520px]:[&_.lk-btn]:h-[26px] min-[520px]:[&_.lk-btn]:min-w-[26px] min-[520px]:[&_.lk-btn]:rounded-lg min-[520px]:[&_.lk-btn]:px-2 min-[520px]:[&_.lk-btn]:text-[12.5px] max-[520px]:[&_.lk-btn]:min-h-11">
      {inset && <div data-window-buttons-space="" aria-hidden="true" className="w-[68px] shrink-0 self-stretch" />}
      <Icon aria-hidden="true" size={16} className={`shrink-0 max-[760px]:mt-0.5 max-[760px]:self-start ${spin ? "motion-safe:animate-spin" : ""} ${tone === "warn" ? "text-warning" : tone === "bad" ? "text-danger" : "text-ink-secondary"}`} />
      <div className="min-w-0 max-w-[calc(100%-26px)] [overflow-wrap:anywhere]">
        <div className="inline font-medium">{title}</div>{text && <> <div className="inline text-ink-secondary">{text}</div></>}
      </div>
      {action}{later}
      {onClose && <IconButton icon={X} name={t("composer.dismissNotice")} onClick={onClose} />}
      {more && <Button kind="quiet" after={slot.expanded ? ChevronUp : ChevronDown} aria-expanded={slot.expanded} onClick={slot.toggle}>{t("ux.face-g6c.band.more", { count: slot.entries.length - 1 })}</Button>}
    </div>
  );
  return slot?.host ? createPortal(line, slot.host) : line;
}

export function splitBand(line: string) {
  const end = line.indexOf(". ");
  return end < 0 ? { title: line } : { title: line.slice(0, end + 1), text: line.slice(end + 2) };
}
