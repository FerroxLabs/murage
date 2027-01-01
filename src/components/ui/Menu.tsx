// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Menu: a button that opens a short list. Rows have one line, or two when the choice needs a word of explanation. Arrows,
// Home and End move, Enter chooses, Escape and Tab close and go back to the button. It lies in the browser's top layer,
// so no card or dialog round it cuts it off, and it opens above the button when there is no room below.
import { createContext, useContext, useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { MENU_EDGE, useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { useMediaQuery } from "@/lib/media-query";
import "./look.css";
import "./look-more.css";

/** Spread it on the Button or IconButton that opens the menu. */
export interface MenuTrigger {
  "aria-haspopup": "menu";
  "aria-expanded": boolean;
  "aria-controls"?: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}
export interface MenuProps {
  /** Spoken name of the list. */
  label: string;
  trigger: (props: MenuTrigger) => ReactNode;
  /** Above the rows: what the choice is about. */
  title?: string;
  face?: ReactNode;
  anchor?: MenuAnchor;
  text?: ReactNode;
  /** The edge it shares with the button. */
  align?: "start" | "end" | "right";
  /** MenuRows and MenuLines. */
  children: ReactNode;
}

interface MenuState {
  close: () => void;
  name: string;
  more: HTMLElement | null;
  show: (button: HTMLElement | null) => void;
}
const List = createContext<MenuState | null>(null);
type Start = "first" | "last";

export function Menu({ trigger, ...list }: MenuProps) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<Start | null>(null);
  const show = (button: HTMLButtonElement, start: Start) => { opener.current = button; setOpen(start); };
  const close = useCallback((back: boolean) => { setOpen(null); if (back) opener.current?.focus(); }, []);
  return (
    <>
      {trigger({
        "aria-haspopup": "menu", "aria-expanded": !!open, "aria-controls": open ? id : undefined,
        onClick: (event) => { if (open) close(true); else show(event.currentTarget, "first"); },
        onKeyDown: (event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          show(event.currentTarget, event.key === "ArrowUp" ? "last" : "first");
        },
      })}
      {open && opener.current && <MenuList {...list} id={id} opener={opener.current} start={open} close={close} />}
    </>
  );
}

/** The open list by itself, for a button in the first screen that loads its menu when it is pressed. */
export function MenuList({ id, label, title, face, text, align, anchor, children, opener, start, close, nested }: Omit<MenuProps, "trigger"> & { nested?: boolean; id: string; opener: HTMLElement; start: Start; close: (back: boolean) => void }) {
  const parent = useContext(List);
  const [more, show] = useState<HTMLElement | null>(null);
  const narrow = useMediaQuery("(max-width: 599px)");
  const [at, setAt] = useState(() => opener.getBoundingClientRect());
  const [width, setWidth] = useState(0);
  const outer = nested ? opener.closest(".lk-menu")?.getBoundingClientRect() : null;
  const side = outer && (narrow ? { x: outer.left, y: outer.top, anchorTop: 0 } : {
    x: outer.right + 4 + width <= window.innerWidth - MENU_EDGE ? outer.right + 4 : outer.left - 4 - width,
    y: at.top, anchorTop: 0,
  });
  const { ref, style } = useAnchoredMenu<HTMLDivElement>(anchor ?? side ?? (align === "right" ? { x: at.right + 8, y: at.top, anchorTop: 0 } : {
    x: align === "end" ? at.right - width : at.left, y: at.bottom + 4, anchorTop: at.top - 4,
  }));
  const closeAll = parent?.close ?? (() => close(true));
  // Into the top layer before the placement measures it: a popover that is not shown has no size.
  const attach = useCallback((node: HTMLDivElement | null) => {
    ref.current = node;
    if (!node?.showPopover || node.matches(":popover-open")) return;
    node.popover = "manual";
    node.showPopover();
  }, [ref]);
  // A second button beside a row (its own menu) is not a stop of its own.
  const rows = () => [...(ref.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not([data-beside])") ?? [])];
  useLayoutEffect(() => {
    const node = ref.current!;
    const measure = () => setWidth(node.offsetWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [ref]);
  useLayoutEffect(() => {
    const all = rows();
    const usable = all.filter(row => row.getAttribute("aria-disabled") !== "true");
    const chosen = usable.find(row => row.matches('[role=menuitemradio][aria-checked=true]'));
    (start === "last" ? usable.at(-1) ?? all.at(-1) : chosen ?? usable[0] ?? all[0])?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it opens
  useLayoutEffect(() => {
    const press = (event: PointerEvent) => { if (event.target instanceof Node && !ref.current?.contains(event.target) && !opener.contains(event.target)) close(false); };
    const follow = (event: Event) => { if (!(event.target instanceof Node && ref.current?.contains(event.target))) setAt(opener.getBoundingClientRect()); };
    document.addEventListener("pointerdown", press, true);
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [close, opener, ref]);
  const onKey = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement && event.key !== "Escape" && event.key !== "Tab") return;
    const all = rows(), now = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") all[(now + 1) % all.length]?.focus();
    else if (event.key === "ArrowUp") all.at(now <= 0 ? -1 : now - 1)?.focus();
    else if (event.key === "Home") all[0]?.focus();
    else if (event.key === "End") all.at(-1)?.focus();
    else if (event.key === "Escape" || (nested && event.key === "ArrowLeft")) close(true);
    else if (event.key === "Tab") closeAll();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    // Focusable itself: a press on the title or between the rows keeps the keyboard here, not on what lies under the menu.
    <div ref={attach} tabIndex={-1} className="lk-menu" data-inplace={nested && narrow ? "" : undefined} style={style} onKeyDown={onKey}>
      {title && <div id={`${id}-head`} className="lk-menu-head">{face}<b dir="auto">{title}</b>{text && <span dir="auto">{text}</span>}</div>}
      <div id={id} role="menu" aria-label={label} aria-describedby={title ? `${id}-head` : undefined}>
        {nested && narrow && <button type="button" className="lk-menu-row" role="menuitem" tabIndex={-1} onClick={() => close(true)}>
          <ChevronLeft className="lk-ico" aria-hidden="true" />{parent?.name}
        </button>}
        <List.Provider value={{ close: closeAll, name: title ?? label, more, show }}>{children}</List.Provider>
      </div>
    </div>
  );
}

export type MenuRowProps = {
  tabIndex?: number;
  "aria-label"?: string;
  "aria-busy"?: boolean;
  /** Keep the menu mounted while this row becomes an editor. */
  keepOpen?: boolean;
  note?: ReactNode;
  icon?: LucideIcon;
  label: string;
  /** The second line: what the choice does, or why it is off. */
  detail?: ReactNode;
  /** The keys that do the same, at the right. */
  keys?: string;
  /** One of several: true draws the tick. */
  chosen?: boolean;
  /** On or off by itself. */
  checked?: boolean;
  /** Cannot be used here. It can still be reached and read. */
  off?: boolean;
  /** Deletes something. Last in the list. */
  danger?: boolean;
} & ({ onSelect: () => void; submenu?: never } | { submenu: ReactNode; onSelect?: never });

export function MenuRow({ icon: Icon, label, detail, note, keys, chosen, checked, off, danger, onSelect, tabIndex = -1, "aria-label": ariaLabel, "aria-busy": busy, keepOpen, submenu }: MenuRowProps) {
  const id = useId();
  const list = useContext(List);
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(timer.current);
  useLayoutEffect(() => cancel, []);
  const expanded = !!list?.more && list.more === button.current;
  const open = () => { if (!off && submenu) list?.show(button.current); };
  const restore = useRef(false);
  useLayoutEffect(() => {
    if (!expanded && restore.current) button.current?.focus();
    restore.current = false;
  }, [expanded]);
  const back = (focus: boolean) => {
    restore.current = focus;
    list?.show(null);
  };
  const on = chosen ?? checked;
  return (
    <>
      <button type="button" ref={button} tabIndex={tabIndex} role={chosen !== undefined ? "menuitemradio" : checked !== undefined ? "menuitemcheckbox" : "menuitem"}
        aria-haspopup={submenu ? "menu" : undefined} aria-expanded={submenu ? expanded : undefined}
        aria-controls={expanded ? `${id}-more` : undefined}
        aria-checked={on} aria-busy={busy} aria-disabled={off || undefined} aria-label={ariaLabel} aria-labelledby={ariaLabel ? undefined : id} aria-describedby={[detail && `${id}-detail`, note && `${id}-note`].filter(Boolean).join(" ") || undefined}
        className="lk-menu-row" data-two={detail ? "" : undefined} data-danger={danger ? "" : undefined}
        onMouseEnter={() => {
          if (!expanded) list?.show(null);
          if (!off && submenu) timer.current = setTimeout(open, 150);
        }} onMouseLeave={cancel}
        onKeyDown={event => {
          if (submenu && event.key === "ArrowRight") { event.preventDefault(); open(); }
        }}
        // Focus goes back to the button first, so a dialog the choice opens knows where to return.
        onClick={() => { if (off) return; cancel(); if (onSelect) { if (!keepOpen) list?.close(); onSelect(); } else open(); }}>
        {Icon && <Icon aria-hidden="true" className="lk-ico" />}
        <span className="lk-pick-main">
          <span id={id} dir="auto" className="lk-menu-label">{label}</span>
          {detail && <span id={`${id}-detail`} dir="auto" className="lk-pick-meta">{detail}</span>}
        </span>
        {note && <span id={`${id}-note`} className="lk-meta">{note}</span>}
        {submenu && <ChevronRight className="lk-ico" aria-hidden="true" />}
        {keys && <kbd>{keys}</kbd>}
        {on && <Check aria-hidden="true" className="lk-ico" />}
      </button>
      {expanded && list?.more && <MenuList nested id={`${id}-more`} label={label} opener={list.more} start="first" close={back}>{submenu}</MenuList>}
    </>
  );
}

export function MenuLine() { return <div role="separator" className="lk-menu-line" />; }
