// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The menus that open from the sidebar rows, including Move to team. Out of
// Sidebar.tsx since 1.0.28 (first-paint budget): the sidebar loads them when the pointer or the keyboard reaches it, so
// they are there by the press.
import { useEffect, useId, useLayoutEffect, useState, type ReactNode, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Archive, BellDot, CheckCheck, BellOff, BookOpen, Check, ClipboardCopy, Copy, Crown, Eye, EyeOff, FolderPlus, Pencil, Pin, PinOff, SlidersHorizontal, Trash2, Users, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { MenuList, MenuLine, MenuRow } from "./ui/Menu";
import { Button, IconButton } from "./ui/Button";
import { Field } from "./ui/Field";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { enterSaves, escapeCancels, imeComposing } from "@/lib/composer-enter";
import { openChiefTransfer } from "@/lib/chief-transfer";
import { conversationNoun } from "@/lib/conversation-noun";
import { copyOrReport } from "@/lib/copy-text";
import { botUnreadThreadIds, markBotRead } from "@/lib/bot-read";
import { botRole, botRolePatch, BOT_ROLE_TITLE } from "@/lib/bot-role";
import { t } from "@/lib/i18n";
import { useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { leadershipPromotionBlocked } from "@/lib/new-team";
import { existingTeams } from "@/lib/project-team";
import { nextRename } from "@/lib/rename";
import { findTask } from "@/lib/task-window";
import { raiseTransientError } from "@/state/chat-error";
import { api, useStore, type Bot, type Group } from "@/state/store";
import { PinToEdgeMenuItem } from "./PinToEdgeMenuItem";

function RowMenu({ anchor, title, face, onClose, children, kind }: {
  anchor: MenuAnchor; title: string; face?: ReactNode; onClose: () => void; children: ReactNode; kind: "bot" | "room" | "section";
}) {
  const id = useId();
  const [opener] = useState(() => document.activeElement?.closest<HTMLElement>('button, [role="button"]'));
  // A right-click can leave focus on body, which would contain every outside press.
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => { if (kind === "section") host?.querySelector("input")?.focus(); }, [host, kind]);
  const label = t("ux.face-g2.menu.actions", { name: title });
  useEffect(() => {
    window.addEventListener("blur", onClose);
    return () => window.removeEventListener("blur", onClose);
  }, [onClose]);
  return <div ref={setHost} {...{ [kind === "section" ? "data-section-picker" : `data-${kind}-menu`]: "" }} aria-label={label}
    onKeyDownCapture={event => { if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
      if (kind !== "section" || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"], input')];
      const index = rows.indexOf(document.activeElement as HTMLElement);
      event.stopPropagation();
      event.preventDefault();
      rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus(); }}>
    {host && <MenuList id={id} anchor={anchor} title={title} face={face} label={label} opener={opener ?? host} start="first"
      close={back => { if (back) opener?.focus({ preventScroll: true }); onClose(); }}>
      {children}
    </MenuList>}
  </div>;
}

export function RoomContextMenu({
  menu,
  onClose,
  onRequestDelete,
  onMoveToSection,
  onArchive,
  onSnooze,
  snoozable = false,
}: {
  menu: { groupId: string } & MenuAnchor;
  onClose: () => void;
  onRequestDelete: (group: Group) => void;
  onMoveToSection: (groupId: string) => void;
  onArchive: (group: Group) => void;
  /** Snooze or wake the channel's open conversation. */
  onSnooze?: (group: Group) => void;
  /** Snooze is a desktop action; elsewhere the entry is not rendered. */
  snoozable?: boolean;
}) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((g) => g.id === menu.groupId);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(group?.name ?? "");
  if (!group) return null;
  const noun = t(`ux.face-g2.menu.${conversationNoun(group)}`);
  const isBotChat = conversationNoun(group) === "chat";
  const saveRename = () => {
    const name = nextRename(group.name, draft);
    if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  return <RowMenu anchor={menu} title={group.name} onClose={onClose} kind="room">
    {renaming ? (
      <div className="flex items-center gap-1 px-1 py-1">
        <Field autoFocus value={draft} maxLength={100} className="min-w-0 flex-1" label={t("ux.face-g2.menu.rename", { name: group.name })}
          onFocus={event => event.currentTarget.select()} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (enterSaves(event)) { event.preventDefault(); saveRename(); }
            if (escapeCancels(event)) { event.preventDefault(); event.stopPropagation(); onClose(); }
          }} />
        <IconButton icon={Check} name={t("ux.face-g2.save")} onClick={saveRename} />
        <IconButton icon={X} name={t("ux.face-g2.cancel")} onClick={onClose} />
      </div>
    ) : <MenuRow keepOpen icon={Pencil} label={t("ux.face-g2.menu.rename", { name: noun })} onSelect={() => { setDraft(group.name); setRenaming(true); }} />}
    {!isBotChat && <MenuRow icon={FolderPlus} label={t("ux.face-g2.menu.move")} onSelect={() => onMoveToSection(group.id)} />}
    {snoozable && onSnooze && <MenuRow icon={BellOff} label={t("ux.face-g2.menu.snooze")} onSelect={() => onSnooze(group)} />}
    <MenuRow icon={ClipboardCopy} label={t("ux.face-g2.menu.copyId")} onSelect={() => void copyOrReport(group.threadId, message => raiseTransientError(dispatch, message))} />
    <MenuLine />
    {!isBotChat && <MenuRow icon={Archive} label={t("ux.face-g2.menu.archive")} onSelect={() => onArchive(group)} />}
    <MenuRow danger icon={Trash2} label={t("ux.face-g2.menu.deleteRoom", { noun })} onSelect={() => onRequestDelete(group)} />
  </RowMenu>;
}

/** A project's chat, from its row in the sidebar: what a thread's own menu has on the project page, less the move to
 * another project, which stays there. Main is the project's own conversation, so it keeps its name. */
export function ThreadContextMenu({ menu, onClose, onSnooze }: {
  menu: { groupId: string; threadId: string; main: boolean } & MenuAnchor;
  onClose: () => void;
  onSnooze?: (name: string) => void;
}) {
  const { state, dispatch } = useStore();
  const task = findTask(state.groups.find((group) => group.id === menu.groupId), menu.threadId);
  const [draft, setDraft] = useState<string | null>(null);
  const placed = useAnchoredMenu<HTMLDivElement>(menu);
  const focus = useMenuFocus(placed.ref);
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest("[data-thread-menu]")) onClose();
    };
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && !event.isComposing && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  if (!task) return null;
  const row = "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70";
  return createPortal(
    <div data-thread-menu {...focus} ref={placed.ref} style={placed.style}
      className="fixed z-40 w-[228px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60">
      {draft !== null ? (
        <form className="flex items-center gap-1 px-2 py-1" onSubmit={(event) => {
          event.preventDefault();
          const title = nextRename(task.title, draft);
          if (title) dispatch({ type: "renameGroupTask", groupId: menu.groupId, threadId: task.threadId, title });
          onClose();
        }}>
          <input autoFocus value={draft} maxLength={100} aria-label={t("projects.page.threadName")}
            onFocus={(event) => event.currentTarget.select()} onChange={(event) => setDraft(event.target.value)}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent" />
          <button type="submit" aria-label="Save thread name" title="Save" className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"><Check size={15} /></button>
        </form>
      ) : !menu.main && (
        <button type="button" className={row} onClick={() => setDraft(task.title)}><Pencil size={16} className="text-ink-secondary" />{t("projects.page.rename")}</button>
      )}
      {onSnooze && <button type="button" className={row} onClick={() => { onClose(); onSnooze(menu.main ? t("projects.page.main") : task.title); }}><BellOff size={16} className="text-ink-secondary" />Snooze…</button>}
      <button type="button" className={row} onClick={() => { void copyOrReport(task.threadId, (message) => raiseTransientError(dispatch, message)); onClose(); }}>
        <ClipboardCopy size={16} className="text-ink-secondary" />Copy conversation ID</button>
    </div>,
    document.body,
  );
}

export function SectionPicker({
  current,
  anchor,
  onClose,
  onAssign,
  allowCreate = true,
}: {
  allowCreate?: boolean;
  /** the target's current section; undefined = none */
  current: string | undefined;
  anchor: MenuAnchor;
  onClose: () => void;
  /** "" clears — the server drops an empty section */
  onAssign: (section: string) => void;
}) {
  const { state } = useStore();
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const target = "botId" in anchor ? state.bots.find(bot => bot.id === anchor.botId)
    : "groupId" in anchor ? state.groups.find(group => group.id === anchor.groupId) : undefined;
  const sections = existingTeams(state.bots, state.groups);
  const label = t("ux.face-g2.menu.newTeam");
  return <RowMenu kind="section" anchor={anchor} title={t("ux.face-g2.menu.moveTitle", { name: target?.name ?? "" })} onClose={onClose}>
    {sections.map(section => <MenuRow key={section} label={section} chosen={current === section} onSelect={() => onAssign(section)} />)}
    <MenuRow label={t("ux.face-g2.menu.none")} chosen={!current} onSelect={() => onAssign("")} />
    {allowCreate && <>
      <MenuLine />
      <form className="flex items-center gap-1.5 px-1 py-1" onSubmit={event => {
        event.preventDefault();
        if (trimmed && trimmed.length <= 60) { onAssign(trimmed); onClose(); }
      }}>
        <Field label={label} placeholder={label} maxLength={60} value={name} onChange={event => setName(event.target.value)} />
        <Button type="submit" disabled={!trimmed || trimmed.length > 60}>{t("ux.face-g2.menu.add")}</Button>
      </form>
    </>}
  </RowMenu>;
}

/** Why this bot cannot be archived right now, or undefined when it can. Both roles are blocked from archiving (a team with no
 * lead is the state `create_bot` refuses to add to), but the reason has to name the role being blocked: a team leader was told
 * to choose another Chief of Staff, which is neither what happened nor something it would fix. The row menu uses this. */
export function archiveRefusal(bot: Bot, visibleBotCount: number): string | undefined {
  const role = botRole(bot);
  if (role === "chief") return t("ux.face-g2.menu.other");
  if (role === "leader") return t("ux.face-g2.menu.lead", { team: bot.section?.trim() || t("ux.face-g2.menu.team") });
  if (visibleBotCount <= 1) return t("ux.face-g2.menu.last");
  return undefined;
}

export function BotContextMenu({
  menu,
  onClose,
  onArchive,
  onToggleHidden,
  onRequestDelete,
  onMoveToSection,
  onSnooze,
  snoozable = false,
}: {
  menu: { botId: string } & MenuAnchor;
  onClose: () => void;
  onArchive: (bot: Bot) => void;
  onToggleHidden: (bot: Bot) => void;
  onRequestDelete: (bot: Bot) => void;
  onMoveToSection: (botId: string) => void;
  /** Snooze or wake the bot's open conversation. */
  onSnooze?: (bot: Bot) => void;
  /** Snooze is a desktop action; elsewhere the entry is not rendered. */
  snoozable?: boolean;
}) {
  const { state, dispatch } = useStore();
  const bot = state.bots.find((b) => b.id === menu.botId);
  if (!bot) return null;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const canCoordinate = engine?.capabilities?.agentsMcp === true;
  const visibleBotCount = state.bots.filter((candidate) => !candidate.hidden).length;
  const role = botRole(bot);
  const archiveHint = archiveRefusal(bot, visibleBotCount);
  const blocked = leadershipPromotionBlocked(role, canCoordinate);
  const read = botUnreadThreadIds(bot).length === 0;
  return <RowMenu kind="bot" title={bot.name} anchor={menu} onClose={onClose} face={<BotAvatar bot={bot} size={20} animated={false} />}>
    <MenuRow icon={SlidersHorizontal} label={t("ux.face-g2.menu.settings")}
      onSelect={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id })} />
    <MenuRow icon={BookOpen} label={t("ux.face-g2.menu.addSkill")} onSelect={() => leaveSettingsPage(() => {
      dispatch({ type: "select", id: bot.id });
      dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "skills", addSkill: true } });
    })} />
    <MenuLine />
    <MenuRow icon={bot.pinned ? PinOff : Pin} label={t(bot.pinned ? "ux.face-g2.menu.unpin" : "ux.face-g2.menu.pin")}
      onSelect={() => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } })} />
    <MenuRow icon={FolderPlus} label={t("ux.face-g2.menu.move")} onSelect={() => onMoveToSection(bot.id)} />
    <MenuRow icon={BellDot} label={t("ux.face-g2.menu.unread")} onSelect={() => dispatch({ type: "markUnread", botId: bot.id })} />
    {snoozable && onSnooze && <MenuRow icon={BellOff} label={t("ux.face-g2.menu.snooze")} onSelect={() => onSnooze(bot)} />}
    <MenuLine />
    <MenuRow label={t("ux.face-g2.menu.more")} submenu={<>
      <PinToEdgeMenuItem botId={bot.id} onPinned={onClose} onError={message => dispatch({ type: "error", message })} />
      <MenuRow icon={role === "chief" ? Crown : Users} off={blocked} detail={blocked && t("ux.face-g2.menu.engine")}
        label={role === "chief" || role === "leader" ? t("ux.face-g2.menu.remove", { role: BOT_ROLE_TITLE[role] }) : t("ux.face-g2.menu.makeLeader")}
        onSelect={() => role === "chief" ? openChiefTransfer({ from: bot.id, source: "sidebar" })
          : dispatch({ type: "updateBot", botId: bot.id, patch: botRolePatch(role === "leader" ? "member" : "leader") })} />
      <MenuRow icon={CheckCheck} label={t("sidebar.markAllRead")} off={read} detail={read && t("ux.face-g2.menu.nothingUnread")} onSelect={() => {
        void markBotRead(bot, threadId => api(`/api/bots/${bot.id}/read`, { method: "POST", body: JSON.stringify({ threadId }) })).then(out => {
          if (out.failed) dispatch({ type: "error", message: t("sidebar.markAllReadFailed") });
        });
      }} />
      <MenuRow icon={Copy} label={t("ux.face-g2.menu.duplicate")} onSelect={() => dispatch({ type: "duplicateBot", botId: bot.id })} />
      <MenuRow icon={ClipboardCopy} label={t("ux.face-g2.menu.copyId")} onSelect={() => void copyOrReport(bot.threadId, message => raiseTransientError(dispatch, message))} />
      <MenuRow icon={bot.sidebarHidden ? Eye : EyeOff} label={t(bot.sidebarHidden ? "ux.face-g2.menu.restore" : "ux.face-g2.menu.hide")} onSelect={() => onToggleHidden(bot)} />
    </>} />
    <MenuLine />
    {role === "chief"
      ? <MenuRow icon={Crown} label={t("ux.face-g2.menu.newChief")} detail={t("ux.face-g2.menu.newChiefWhy", { name: bot.name })}
          onSelect={() => openChiefTransfer({ from: bot.id, source: "archive" })} />
      : <MenuRow icon={Archive} label={t("ux.face-g2.menu.archive")} off={!!archiveHint} detail={archiveHint} onSelect={() => onArchive(bot)} />}
    <MenuRow danger icon={Trash2} label={t("ux.face-g2.menu.delete")} onSelect={() => onRequestDelete(bot)} />
  </RowMenu>;
}

export function useMenuFocus(ref: RefObject<HTMLDivElement | null>) {
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    // Unless a field in it asked for the focus.
    if (!menu.contains(document.activeElement)) menu.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    return () => { if (menu.contains(document.activeElement)) opener?.focus({ preventScroll: true }); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it opens
  return {
    // Before the choice itself, so that a dialog it opens knows where to return.
    onClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => { if ((event.target as Element).closest("button")) opener?.focus({ preventScroll: true }); },
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // The window's listener closes the menu; nothing behind it takes the key as well.
      if (event.key === "Escape") event.preventDefault();
      // A field keeps the arrows unless it is one of the menu's rows; an input method choosing a candidate always does.
      if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || imeComposing(event.nativeEvent) || (event.target as Element).matches("input:not([data-menu-item])")) return;
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), [data-menu-item]")];
      if (!items.length) return;
      event.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[event.key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1]?.focus();
    },
  };
}
