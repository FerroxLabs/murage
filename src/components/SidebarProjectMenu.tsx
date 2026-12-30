// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A project's own menu, from its row in the sidebar (1.0.29): everything a drag does, without dragging. A small menu at the
// row with the teams beside it; on a phone the same rows are a sheet, and the teams take their place in it.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Archive, BellOff, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ClipboardCopy, FolderMinus, FolderUp, Pencil, Trash2, Upload, Users, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { copyOrReport } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { existingTeams } from "@/lib/project-team";
import { nextRename } from "@/lib/rename";
import { raiseTransientError } from "@/state/chat-error";
import { useStore, type Group } from "@/state/store";
import { PhoneSheet } from "./phone/PhoneSheet";
import { useMenuFocus } from "./SidebarRowMenus";

export interface ProjectMenuProps {
  menu: { groupId: string } & MenuAnchor;
  phone: boolean;
  /** Where the project can go under its heading; absent = the list cannot be arranged now. */
  steps?: { up: boolean; down: boolean };
  onClose: () => void;
  /** "" takes it out of its team. */
  onTeam: (group: Group, section: string) => void;
  /** Absent where files cannot be copied into the project: the computer takes them only from its own window. */
  onAddFiles?: (group: Group, folder: boolean) => void;
  onStep: (group: Group, step: -1 | 1) => void;
  /** Absent where a chat cannot be snoozed. */
  onSnooze?: (group: Group) => void;
  onArchive: (group: Group) => void;
  onDelete: (group: Group) => void;
}

export function ProjectMenu({ menu, phone, steps, onClose, onTeam, onAddFiles, onStep, onSnooze, onArchive, onDelete }: ProjectMenuProps) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((row) => row.id === menu.groupId);
  const [draft, setDraft] = useState<string | null>(null);
  const [teams, setTeams] = useState<{ x: number; y: number } | null>(null);
  const teamsRow = useRef<HTMLButtonElement>(null);
  if (!group) return null;

  const done = (run: () => void) => () => { onClose(); run(); };
  const row = (Icon: LucideIcon, label: string, run: () => void, more: { off?: boolean; danger?: boolean; chosen?: boolean; opens?: boolean; ref?: RefObject<HTMLButtonElement | null> } = {}) => (
    <button key={label} ref={more.ref} type="button" role={more.chosen === undefined ? "menuitem" : "menuitemradio"} aria-checked={more.chosen} disabled={more.off} onClick={run}
      aria-haspopup={more.opens ? "menu" : undefined} aria-expanded={more.opens ? Boolean(teams) : undefined} className="sb-pm-row" data-danger={more.danger ? "" : undefined}>
      <span aria-hidden="true" className="sb-pm-row__icon"><Icon size={phone ? 18 : 16} /></span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {more.chosen && <Check size={15} aria-hidden="true" className="shrink-0" />}
      {more.opens && !phone && <ChevronRight size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
    </button>
  );
  const openTeams = () => {
    const box = teamsRow.current!.getBoundingClientRect();
    setTeams({ x: box.right + 12, y: box.top - 8 });
  };
  const closeTeams = () => { teamsRow.current?.focus(); setTeams(null); };
  const teamRows = <>
    {existingTeams(state.bots, state.groups).map((section) => row(Users, section, done(() => { if (section !== group.section) onTeam(group, section); }), { chosen: section === group.section }))}
    {group.section && row(FolderMinus, "Remove from team", done(() => onTeam(group, "")))}
    {!group.section && !existingTeams(state.bots, state.groups).length && <p className="px-3 py-2 text-[13px] text-ink-secondary">No teams yet.</p>}
  </>;
  const rows = draft !== null ? (
    <form className="flex items-center gap-1 px-1 py-1" onSubmit={(event) => {
      event.preventDefault();
      const name = nextRename(group.name, draft);
      onClose();
      if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    }}>
      <input autoFocus value={draft} maxLength={100} aria-label={`Rename ${group.name}`} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)}
        className="min-h-9 min-w-0 flex-1 rounded-lg bg-raised px-2 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-focus max-md:min-h-11 max-md:text-[16px]" />
      <button type="submit" aria-label="Save project name" title="Save" className="grid size-9 shrink-0 place-items-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink max-md:size-11"><Check size={15} /></button>
    </form>
  ) : <>
    {row(Pencil, "Rename project", () => setDraft(group.name))}
    {row(Users, "Move to team…", () => teams && !phone ? closeTeams() : openTeams(), { opens: true, ref: teamsRow })}
    {onAddFiles && row(Upload, "Add files…", done(() => onAddFiles(group, false)))}
    {onAddFiles && "webkitdirectory" in HTMLInputElement.prototype && row(FolderUp, "Add a folder…", done(() => onAddFiles(group, true)))}
    {steps && row(ChevronUp, "Move up", done(() => onStep(group, -1)), { off: !steps.up })}
    {steps && row(ChevronDown, "Move down", done(() => onStep(group, 1)), { off: !steps.down })}
    {onSnooze && row(BellOff, "Snooze…", done(() => onSnooze(group)))}
    {row(ClipboardCopy, "Copy conversation ID", done(() => void copyOrReport(group.threadId, (message) => raiseTransientError(dispatch, message))))}
    {row(Archive, "Archive", done(() => onArchive(group)))}
    <hr className="sb-pm-line" />
    {row(Trash2, "Delete project", done(() => onDelete(group)), { danger: true })}
  </>;

  if (phone) return createPortal(
    <PhoneSheet title={teams ? "Move to team" : group.name} onClose={onClose}>
      <div className="sb-pm" data-sheet="" data-project-menu="">
        {teams ? <>{row(ChevronLeft, t("allChats.back"), () => setTeams(null))}{teamRows}</> : rows}
      </div>
    </PhoneSheet>, document.body);
  return createPortal(<div data-project-menu="" className="contents">
    <Floating anchor={menu} label={group.name} onClose={onClose} onArrow={(key) => { if (key === "ArrowRight" && document.activeElement === teamsRow.current) openTeams(); }}>{rows}</Floating>
    {teams && <Floating anchor={teams} label="Move to team" title="Move to team" onClose={closeTeams} onArrow={(key) => { if (key === "ArrowLeft") closeTeams(); }}>{teamRows}</Floating>}
  </div>, document.body);
}

/** One of the two boxes. A press outside both closes them; Escape and Left close the teams first. */
function Floating({ anchor, label, title, onClose, onArrow, children }: {
  anchor: MenuAnchor; label: string; title?: string; onClose: () => void; onArrow: (key: string) => void; children: React.ReactNode;
}) {
  const placed = useAnchoredMenu<HTMLDivElement>(anchor);
  const focus = useMenuFocus(placed.ref);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const outside = (event: Event) => { if (!(event.target instanceof Element && event.target.closest("[data-project-menu]"))) close.current(); };
    const away = () => close.current();
    window.addEventListener("mousedown", outside);
    window.addEventListener("blur", away);
    return () => { window.removeEventListener("mousedown", outside); window.removeEventListener("blur", away); };
  }, []);
  return <div role="menu" aria-label={label} ref={placed.ref} style={placed.style} className={cn("sb-pm fixed z-40", title && "sb-pm--teams")}
    onClickCapture={focus.onClickCapture}
    onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      focus.onKeyDown(event);
      if (!(event.target as Element).matches("input")) onArrow(event.key);
    }}>
    {title && <div aria-hidden="true" className="sb-pm-title">{title}</div>}
    {children}
  </div>;
}
