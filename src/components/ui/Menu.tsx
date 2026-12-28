// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Menu: a button that opens a short list. Rows have one line, or two when the choice needs a word of explanation. Arrows,
// Home and End move, Enter chooses, Escape and Tab close and go back to the button. It lies in the browser's top layer,
// so no card or dialog round it cuts it off, and it opens above the button when there is no room below.
import { createContext, useContext, useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Check, type LucideIcon } from "lucide-react";
import { useAnchoredMenu } from "@/lib/menu-placement";
import { Lead } from "./Row";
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
  text?: ReactNode;
  /** The edge it shares with the button. */
  align?: "start" | "end";
  /** MenuRows and MenuLines. */
  children: ReactNode;
}

const Close = createContext<() => void>(() => undefined);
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
export function MenuList({ id, label, title, text, align, children, opener, start, close }: Omit<MenuProps, "trigger"> & { id: string; opener: HTMLElement; start: Start; close: (back: boolean) => void }) {
  const [at, setAt] = useState(() => opener.getBoundingClientRect());
  const [width, setWidth] = useState(0);
  const { ref, style } = useAnchoredMenu<HTMLDivElement>({ x: align === "end" ? at.right - width : at.left, y: at.bottom + 4, anchorTop: at.top - 4 });
  // Into the top layer before the placement measures it: a popover that is not shown has no size.
  const attach = useCallback((node: HTMLDivElement | null) => { ref.current = node; if (node?.showPopover && !node.matches(":popover-open")) node.showPopover(); }, [ref]);
  // A second button beside a row (its own menu) is not a stop of its own.
  const rows = () => [...(ref.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not([data-beside])") ?? [])];
  useLayoutEffect(() => {
    setWidth(ref.current?.offsetWidth ?? 0);
    const all = rows();
    (start === "last" ? all.at(-1) : all.find((row) => row.getAttribute("role") === "menuitemradio" && row.getAttribute("aria-checked") === "true") ?? all[0])?.focus({ preventScroll: true });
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
    const all = rows(), now = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") all[(now + 1) % all.length]?.focus();
    else if (event.key === "ArrowUp") all.at(now <= 0 ? -1 : now - 1)?.focus();
    else if (event.key === "Home") all[0]?.focus();
    else if (event.key === "End") all.at(-1)?.focus();
    else if (event.key === "Escape" || event.key === "Tab") close(true);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    // Focusable itself: a press on the title or between the rows keeps the keyboard here, not on what lies under the menu.
    <div ref={attach} popover="manual" tabIndex={-1} className="lk-menu" style={style} onKeyDown={onKey}>
      {title && <div id={`${id}-head`} className="lk-menu-head"><b dir="auto">{title}</b>{text && <span dir="auto">{text}</span>}</div>}
      <div id={id} role="menu" aria-label={label} aria-describedby={title ? `${id}-head` : undefined}><Close.Provider value={() => close(true)}>{children}</Close.Provider></div>
    </div>
  );
}

export interface MenuRowProps {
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
  onSelect: () => void;
}

export function MenuRow({ icon: Icon, label, detail, keys, chosen, checked, off, danger, onSelect }: MenuRowProps) {
  const id = useId();
  const close = useContext(Close);
  const on = chosen ?? checked;
  return (
    <button type="button" tabIndex={-1} role={chosen !== undefined ? "menuitemradio" : checked !== undefined ? "menuitemcheckbox" : "menuitem"}
      aria-checked={on} aria-disabled={off || undefined} aria-labelledby={id} aria-describedby={detail ? `${id}-detail` : undefined}
      className="lk-menu-row" data-two={detail ? "" : undefined} data-danger={danger ? "" : undefined}
      // Focus goes back to the button first, so a dialog the choice opens knows where to return.
      onClick={() => { if (off) return; close(); onSelect(); }}>
      {Icon && (detail ? <Lead icon={Icon} /> : <Icon aria-hidden="true" className="lk-ico" />)}
      <span className="lk-pick-main">
        <span id={id} dir="auto" className="lk-menu-label">{label}</span>
        {detail && <span id={`${id}-detail`} dir="auto" className="lk-pick-meta">{detail}</span>}
      </span>
      {keys && <kbd>{keys}</kbd>}
      {on && <Check aria-hidden="true" className="lk-ico" />}
    </button>
  );
}

export function MenuLine() { return <div role="separator" className="lk-menu-line" />; }
