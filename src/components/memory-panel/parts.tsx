// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The small parts of the memory panel: its buttons, its card and its menu (design memory-files-2, m-*.png).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { memoryAudienceLabel } from "../MemorySettings";

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
/** Drawn 28 high, answering on at least 32 (design 3.7): the ::after carries the rest. */
const HIT = "relative after:absolute after:-inset-0.5 after:content-['']";
export const strongButton = `${HIT} ${FOCUS} inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-lg bg-ink px-2.5 py-1 text-[13px] font-medium text-app hover:opacity-90 disabled:opacity-45 aria-disabled:opacity-45`;
export const lineButton = `${HIT} ${FOCUS} inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-lg border border-hairline/50 bg-card px-2.5 py-1 text-[13px] font-medium text-ink hover:bg-raised-hover disabled:opacity-45 aria-disabled:opacity-45`;
export const quietButton = `${HIT} ${FOCUS} inline-flex min-h-7 shrink-0 items-center rounded-lg px-2.5 py-1 text-[13px] text-ink-secondary hover:bg-raised-hover hover:text-ink disabled:opacity-45`;
export const linkButton = `${FOCUS} rounded-sm font-medium text-ink underline decoration-ink-secondary/60 underline-offset-[3px] hover:decoration-ink`;
export const iconButton = `${FOCUS} inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised-hover hover:text-ink disabled:opacity-45`;
export const groupHeading = "text-[12.5px] font-semibold text-ink-secondary";

/** Where a memory is stored. The server names a bot's scope with the bot's name alone. */
export const keptLabel = (scope: { kind: string; label: string }) => scope.kind === "bot" ? t("memoryPanel.ownMemory", { name: scope.label }) : memoryAudienceLabel(scope);

/** The orange block: something waits on the owner. */
export function AskCard({ title, aside, children, label }: { title: ReactNode; aside?: ReactNode; children: ReactNode; label: string }) {
  return <section aria-label={label} className="overflow-hidden rounded-xl border border-accent-border/60 bg-accent-soft">
    <header className="flex min-h-12 items-center justify-between gap-2 py-2 pr-3 pl-[13px]"><h3 className="min-w-0 text-[13.5px] font-semibold text-accent-text">{title}</h3>{aside}</header>
    <div className="space-y-[3px] px-[3px] pb-[3px]">{children}</div>
  </section>;
}
export const AskItem = ({ children, id }: { children: ReactNode; id?: string }) => <div data-memory-item={id} className="rounded-[10px] bg-card px-3 py-3">{children}</div>;
/** A quiet block inside the list or an opened memory. */
export function NoteCard({ title, children, actions, alert }: { title?: ReactNode; children?: ReactNode; actions?: ReactNode; alert?: boolean }) {
  return <div role={alert ? "alert" : undefined} className="rounded-xl bg-card px-3 py-2.5">
    {title && <p className="text-[14px] font-medium">{title}</p>}
    {children && <div className="mt-0.5 text-[12.5px] leading-[1.4] text-ink-secondary">{children}</div>}
    {actions && <div className="mt-2.5 flex flex-wrap items-center gap-2">{actions}</div>}
  </div>;
}
export function Centre({ icon: Icon, title, children, action }: { icon: LucideIcon; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="flex flex-col items-center px-8 pt-12 text-center">
    <span aria-hidden="true" className="mb-3 inline-flex size-9 items-center justify-center rounded-xl bg-raised"><Icon size={16} /></span>
    <p className="text-[14px] font-medium">{title}</p>
    {children && <p className="mt-1 max-w-64 text-[13px] text-ink-secondary">{children}</p>}
    {action && <div className="mt-3">{action}</div>}
  </div>;
}

/** What happens to the pin when a proposal replaces a pinned memory. Nothing is chosen for the owner (design 2.2). */
export function PinChoice({ id, value, disabled, onChange }: { id: string; value: string; disabled?: boolean; onChange: (choice: "transfer" | "unpin") => void }) {
  return <fieldset disabled={disabled} className="mt-1.5 space-y-0.5 text-[13px] text-ink"><legend className="sr-only">{t("memoryCorrection.pinLegend")}</legend>
    {(["transfer", "unpin"] as const).map(choice => <label key={choice} className="flex min-h-7 items-center gap-2"><input type="radio" name={`memory-pin-${id}`} value={choice} checked={value === choice} onChange={() => onChange(choice)} />{t(choice === "transfer" ? "memoryPanel.pinMove" : "memoryPanel.unpin")}</label>)}
  </fieldset>;
}

/** A button with a menu under it. Arrow keys, Home and End move, Escape closes and gives the focus back. */
export function Menu({ name, icon: Icon, className, on, width, children, disabled, testId, onClose, label, left }: { onClose?: () => void; label?: string; left?: boolean; name: string; icon?: LucideIcon; className?: string; on?: boolean; width?: string; disabled?: boolean; testId?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), id = useId();
  const items = () => [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled]), input[type="search"]') ?? [])];
  const close = (refocus = true) => { setOpen(false); onClose?.(); if (refocus) trigger.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close(false); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);
  return <div className="relative shrink-0">
    <button ref={trigger} type="button" disabled={disabled} data-testid={testId} aria-label={name} title={name} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} className={cn(className ?? iconButton, (open || on) && "bg-raised text-ink")} onClick={() => open ? close() : setOpen(true)}>{Icon && <Icon size={16} aria-hidden="true" />}{label && <><span className="max-w-48 truncate">{label}</span><ChevronDown size={14} aria-hidden="true" /></>}</button>
    {open && <div ref={box} id={id} role="menu" aria-label={name} style={width ? { width } : undefined}
      className={cn("absolute top-full z-30 mt-1.5 max-h-[min(70vh,34rem)] w-66 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-hairline/60 bg-card p-1.5 shadow-[var(--ui-lift-shadow)]", left ? "left-0" : "right-0")}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
        if (event.key === "Tab") { close(false); return; }
        const list = items(), at = list.indexOf(document.activeElement as HTMLElement);
        const next = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1 + list.length : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : -1;
        if (next >= 0 && list.length) { event.preventDefault(); event.stopPropagation(); list[next % list.length]!.focus(); }
      }}>{children(() => close())}</div>}
  </div>;
}
export const MenuTitle = ({ children }: { children: ReactNode }) => <p role="presentation" className={cn(groupHeading, "px-2.5 pt-1.5 pb-1")}>{children}</p>;
export const MenuLine = () => <div role="separator" className="mx-1 my-1.5 h-px bg-hairline/30" />;
export function MenuItem({ children, note, checked, more, icon: Icon, disabled, onPick, role = checked === undefined ? "menuitem" : "menuitemradio", aside }: { children: ReactNode; note?: ReactNode; checked?: boolean; more?: boolean; icon?: LucideIcon; disabled?: boolean; role?: string; aside?: ReactNode; onPick: () => void }) {
  return <button type="button" role={role} aria-checked={checked} disabled={disabled} tabIndex={-1} onClick={onPick}
    className={cn("flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13.5px] font-medium hover:bg-raised-hover focus-visible:bg-raised-hover focus-visible:outline-none disabled:opacity-45", checked && role === "menuitemradio" && "bg-raised")}>
    {Icon && <Icon size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
    <span className="min-w-0 flex-1 break-words">{children}{note && <span className="block text-[12.5px] leading-[1.35] font-normal text-ink-secondary">{note}</span>}</span>
    {aside}
    {checked && role === "menuitemradio" && <Check size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
    {more && <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
  </button>;
}
