import { BookOpen, ChevronDown, GripVertical, Loader2, MoreHorizontal } from "lucide-react";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { TeamSettingsFocus } from "@/lib/team-manage";
import {
  sidebarAttentionLabel,
  type SidebarSectionAttention,
} from "@/lib/sidebar-attention";

export function SidebarSectionHeader({
  name,
  collapsed,
  count,
  working = 0,
  attention,
  onToggle,
  reorderable,
  dragging,
  onDragStart,
  onDragEnd,
  onMove,
  onEditInstructions,
  onManage,
  moveHere,
  refuses,
  aside,
  here,
}: {
  name: string;
  collapsed: boolean;
  /** How many rows a folded section holds: in its tooltip, not drawn (1.0.28 design lock). */
  count?: number;
  working?: number;
  /** The View button: this is the list's own heading, "Your bots" (1.0.28). */
  aside?: ReactNode;
  /** Folded over the chat that is on screen. */
  here?: boolean;
  /** A dragged bot would land in this team: the header says so (UI-SIDEBAR-PILLS-1222 §4.1.5). */
  moveHere?: boolean;
  /** What is being dragged cannot go here, in words: dimming alone says it to nobody who cannot see it. */
  refuses?: string;
  attention?: SidebarSectionAttention;
  onToggle?: () => void;
  reorderable: boolean;
  dragging: boolean;
  onDragStart?: (event: DragEvent<HTMLSpanElement>) => void;
  onDragEnd?: () => void;
  onMove?: (direction: -1 | 1) => void;
  /** Teams only: opens the same instructions editor as the Team map. */
  onEditInstructions?: () => void;
  /** Teams only: rename, members and lead, delete (TeamSettingsDialog). */
  onManage?: (focus: TeamSettingsFocus) => void;
}) {
  const attentionLabel = attention ? sidebarAttentionLabel(working ? { ...attention, working } : attention) : "";
  const work = working > 0 && <span aria-hidden={attention ? true : undefined} className="shrink-0 whitespace-nowrap text-xs text-ink-secondary">{t("ux.l6b.rail.working", { n: working })}</span>;
  const onHeaderKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!reorderable || !event.altKey) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onMove?.(-1);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      onMove?.(1);
    }
  };

  // Part of the heading's name: read with it, wherever the reader stands.
  const refusal = refuses && <span className="sr-only">{refuses}</span>;
  return (
    // UI-SIDEBAR-PILLS-1222 §4.1: one 28px header, no rule; the chevron turns instead of swapping icons.
    <div className="sb-head" data-section={name} data-list-head={aside ? "" : undefined} data-here={here ? "" : undefined}>
      {onToggle ? (
        <button
          type="button"
          data-sb-stop=""
          onClick={onToggle}
          onKeyDown={onHeaderKeyDown}
          aria-expanded={!collapsed}
          aria-keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          title={`${collapsed ? "Expand" : "Collapse"} ${name}${collapsed && count ? ` (${count})` : ""}${reorderable ? ". Alt+Up/Down reorders it." : ""}`}
          className="sb-head__toggle text-left"
        >
          <ChevronDown aria-hidden="true" className="sb-head__chev" />
          <span className="sb-head__label">{name}</span>
          {work}
          {attention && attention.waiting > 0 && (
            <span
              aria-hidden="true"
              className="sb-need"
            >
              {attention.waiting}
            </span>
          )}
          {attention && (working > 0 || attention.working > 0) && (
            <Loader2
              aria-hidden="true"
              size={11}
              className="shrink-0 animate-spin text-accent"
            />
          )}
          {attentionLabel && <span className="sr-only">{attentionLabel}</span>}
          {refusal}
        </button>
      ) : (
        <div className="sb-head__toggle cursor-default">
          <span className="sb-head__label">{name}</span>
          {work}
          {refusal}
        </div>
      )}
      {moveHere && <span className="sb-movehere">Move here</span>}
      {onEditInstructions && (
        <button
          type="button"
          onClick={onEditInstructions}
          aria-label={`Edit ${name} team instructions`}
          title="Team instructions"
          className="sb-head__act"
        >
          <BookOpen size={12} />
        </button>
      )}
      {onManage && <TeamSectionMenu name={name} onManage={onManage} />}
      {reorderable && onDragStart && (
        <span
          aria-hidden="true"
          draggable
          title="Drag to reorder"
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          className={cn("sb-grip", dragging && "cursor-grabbing")}
        >
          <GripVertical size={13} />
        </span>
      )}
      {aside}
    </div>
  );
}

const TEAM_MENU_ITEMS: ReadonlyArray<readonly [TeamSettingsFocus, string]> = [
  ["rename", "Rename team"],
  ["members", "Manage members and lead"],
  ["delete", "Delete team"],
];

/** The team heading's "..." menu. A real menu: Enter, Space or ArrowDown
 * opens it on the first item, arrows and Home/End move, Escape closes it and
 * gives focus back to the button. The button is drawn small to fit the
 * heading but takes taps across 44px. */
function TeamSectionMenu({ name, onManage }: { name: string; onManage: (focus: TeamSettingsFocus) => void }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const close = (event: MouseEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const move = (index: number) => {
      event.preventDefault();
      list[(index + list.length) % list.length]?.focus();
    };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(list.length - 1);
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "Tab") setOpen(false);
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`${name} team options`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Team options"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        className="sb-head__act after:absolute after:-inset-2.5 after:content-[''] focus-visible:outline-2 focus-visible:outline-focus"
      >
        <MoreHorizontal size={13} />
      </button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`${name} team options`}
          onKeyDown={onMenuKeyDown}
          className="absolute right-2 top-full z-30 mt-1 w-56 rounded-xl border border-hairline/50 bg-card py-1 shadow-xl"
        >
          {TEAM_MENU_ITEMS.map(([focus, label]) => (
            <button
              key={focus}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                // Back on the button first, so the dialog returns focus here.
                buttonRef.current?.focus();
                onManage(focus);
              }}
              className={cn(
                "flex min-h-11 w-full items-center px-3.5 text-left text-[13.5px] hover:bg-raised/70 focus:bg-raised/70",
                focus === "delete" ? "text-danger" : "text-ink",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
