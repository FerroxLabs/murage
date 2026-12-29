// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The small parts the Files panel is drawn with (approved design of 26 December 2026): its buttons, a file's name and picture, the
// dots menu, a fold and the one message in the middle. Words come from the caller.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Archive, ChevronDown, ChevronRight, Code, Ellipsis, File, FileText, Globe, Image, Play, Presentation, Table, Volume2, type LucideIcon } from "lucide-react";
import { endingColumns, entryKindKey, splitFileName } from "@/lib/files-view";
import { t } from "@/lib/i18n";
import "./files.css";

export function FlButton({ kind, small, icon: Icon, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "strong" | "quiet"; small?: boolean; icon?: LucideIcon }) {
  return <button type="button" {...rest} className={`fl-btn ${rest.className ?? ""}`} data-kind={kind} data-small={small || undefined} data-icon={children === undefined || undefined}>{Icon && <Icon aria-hidden="true" />}{children}</button>;
}

const KIND_ICONS: Record<string, LucideIcon> = { document: FileText, pdf: FileText, webPage: Globe, picture: Image, spreadsheet: Table, presentation: Presentation, sound: Volume2, video: Play, archive: Archive, text: FileText, code: Code };
/** The picture for a kind of file, from the same list as its word. */
export function kindIcon(name: string): LucideIcon {
  return KIND_ICONS[entryKindKey({ name, relativePath: name, kind: "file", state: "local" }).split(".").at(-1)!] ?? File;
}

/** The exact name. When there is no room the middle gives way; the full name is the tooltip. The two parts are inline boxes, not
 * flex items, so selecting the name copies it as one. */
export function FileName({ name, title = name, ...rest }: { name: string; title?: string; "data-testid"?: string }) {
  const [start, end] = splitFileName(name);
  return <span {...rest} className="fl-name" title={title}>{end ? <><span data-part="start" style={{ maxWidth: `calc(100% - ${endingColumns(end) + 2}ch)` }}>{start}</span><span data-part="end">{end}</span></> : start}</span>;
}

export interface MenuEntry { key: string; icon: LucideIcon; label: string; help?: string; disabled?: boolean; onPick: () => void }

/** The dots and their menu: opens on the first entry, arrows and Home/End move, Escape closes and gives the focus back. */
export function DotsMenu({ entries, label = t("chatHeader.more"), className }: { entries: MenuEntry[]; label?: string; className?: string }) {
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const close = (focus = true) => { setAt(null); if (focus) button.current?.focus(); };
  const open = () => {
    const box = button.current!.getBoundingClientRect();
    setAt({ top: box.bottom + 6, right: Math.max(8, window.innerWidth - box.right - 8) });
  };
  useLayoutEffect(() => {
    const box = menu.current;
    if (!at || !box) return;
    // Lower than the window allows: open upwards instead of off the edge.
    const over = at.top + box.offsetHeight + 8 - window.innerHeight;
    if (over > 0) box.style.top = `${Math.max(8, at.top - over)}px`;
    items()[0]?.focus();
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const away = (event: Event) => { if (!(event.target instanceof Node) || (!menu.current?.contains(event.target) && !button.current?.contains(event.target))) close(false); };
    const resize = () => close(false);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", resize);
    return () => { window.removeEventListener("pointerdown", away, true); window.removeEventListener("resize", resize); };
  }, [at]);
  const onKeyDown = (event: KeyboardEvent) => {
    const list = items(), index = list.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : null;
    if (next !== null) { event.preventDefault(); list[(next + list.length) % list.length]?.focus(); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === "Tab") close();
  };
  if (!entries.length) return null;
  return (
    <>
      <button ref={button} type="button" className={className ?? "fl-btn"} data-icon aria-label={label} title={label} aria-haspopup="menu" aria-expanded={at !== null}
        onClick={() => (at ? close() : open())} onKeyDown={event => { if (event.key === "ArrowDown" && !at) { event.preventDefault(); open(); } }}><Ellipsis aria-hidden="true" /></button>
      {at && createPortal(
        <div className="fl"><div ref={menu} className="fl-menu" role="menu" aria-label={label} style={at} onKeyDown={onKeyDown}>
          {entries.map(({ key, icon: Icon, label: words, help, disabled, onPick }) => (
            <button key={key} type="button" role="menuitem" tabIndex={-1} data-menu-key={key} aria-disabled={disabled || undefined} onClick={() => { if (disabled) return; close(); onPick(); }}>
              <Icon aria-hidden="true" /><span>{words}{help && <small>{help}</small>}</span>
            </button>
          ))}
        </div></div>, document.body)}
    </>
  );
}

export function Fold({ title, count, children, onOpen }: { title: string; count?: number; children: ReactNode; onOpen?: () => void }) {
  const [open, setOpen] = useState(false), id = useId(), body = useRef<HTMLDivElement>(null);
  // Opened at the foot of the panel, its content would start out of sight.
  useEffect(() => { if (open) body.current?.scrollIntoView?.({ block: "nearest" }); }, [open]);
  return (
    <>
      <button type="button" className="fl-fold" aria-expanded={open} aria-controls={id} onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>
        {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}<span>{title}{count === undefined ? "" : ` · ${count}`}</span>
      </button>
      <div ref={body} id={id} hidden={!open}>{open && children}</div>
    </>
  );
}

export function Middle({ icon: Icon, title, text, children, ...rest }: { icon: LucideIcon; title: ReactNode; text?: ReactNode; children?: ReactNode; role?: string; "data-testid"?: string; "data-code"?: string }) {
  return <div {...rest} className="fl-mid"><span><Icon aria-hidden="true" /></span><b>{title}</b>{text && <p>{text}</p>}{children && <div className="fl-acts">{children}</div>}</div>;
}
