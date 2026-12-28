// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The menus that open from the sidebar's rows and its +: a channel's, "Move to team", what + makes, and a bot's. Out of
// Sidebar.tsx since 1.0.28 (first-paint budget): the sidebar loads them when the pointer or the keyboard reaches it, so
// they are there by the press.
import { useEffect, useLayoutEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Archive, ArrowDownToLine, BellDot, CheckCheck, BellOff, BookOpen, Bot as BotIcon, Check, ClipboardCopy, Copy, Crown, Eye, EyeOff, FolderMinus, FolderPlus, LayoutTemplate, Network, Pencil, Pin, PinOff, MessageSquarePlus, SlidersHorizontal, Target, Trash2, Users, X } from "lucide-react";
import { enterSaves, escapeCancels, imeComposing } from "@/lib/composer-enter";
import { openChiefTransfer } from "@/lib/chief-transfer";
import { cn } from "@/lib/cn";
import { conversationNoun } from "@/lib/conversation-noun";
import { copyOrReport } from "@/lib/copy-text";
import { botUnreadThreadIds, markBotRead } from "@/lib/bot-read";
import { botRole, botRolePatch, BOT_ROLE_TITLE } from "@/lib/bot-role";
import { t } from "@/lib/i18n";
import { useAnchoredMenu, type MenuAnchor } from "@/lib/menu-placement";
import { LEADERSHIP_BLOCKED_HINT, leadershipPromotionBlocked } from "@/lib/new-team";
import { existingTeams } from "@/lib/project-team";
import { nextRename } from "@/lib/rename";
import { raiseTransientError } from "@/state/chat-error";
import { api, useStore, type Bot, type Group } from "@/state/store";
import { PinToEdgeMenuItem } from "./PinToEdgeMenuItem";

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
  onRequestDelete: (group: { id: string; name: string }) => void;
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
  // Measured and kept inside the window: flips above the row, or scrolls.
  const placed = useAnchoredMenu<HTMLDivElement>(menu);
  const focus = useMenuFocus(placed.ref);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-room-menu]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !imeComposing(e) && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  if (!group) return null;
  const noun = conversationNoun(group);
  const isBotChat = noun === "chat";
  const saveRename = () => {
    const name = nextRename(group.name, draft);
    if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  return createPortal(
    <div
      data-room-menu
      {...focus}
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[228px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      {renaming ? (
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            autoFocus
            value={draft}
            maxLength={100}
            aria-label={`Rename ${group.name}`}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (enterSaves(event)) {
                event.preventDefault();
                saveRename();
              }
              if (escapeCancels(event)) {
                event.preventDefault();
                onClose();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          />
          <button
            type="button"
            onClick={saveRename}
            aria-label={`Save ${noun} name`}
            title="Save"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Check size={15} />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Cancel ${noun} rename`}
            title="Cancel"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      ) : (
        <button
          onClick={() => {
            setDraft(group.name);
            setRenaming(true);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <Pencil size={16} className="text-ink-secondary" />
          {`Rename ${noun}`}
        </button>
      )}
      {!isBotChat && (
        <button
          onClick={() => {
            onClose();
            onMoveToSection(group.id);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <FolderPlus size={16} className="text-ink-secondary" />
          Move to team…
        </button>
      )}
      {snoozable && onSnooze && (
        <button
          onClick={() => {
            onClose();
            onSnooze(group);
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <BellOff size={16} className="text-ink-secondary" />
          Snooze…
        </button>
      )}
      <button
        onClick={() => {
          void copyOrReport(group.threadId, (message) => raiseTransientError(dispatch, message));
          onClose();
        }}
        className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
      >
        <ClipboardCopy size={16} className="text-ink-secondary" />
        Copy conversation ID
      </button>
      {/* Archive, above the line from Delete on purpose. Filing something
          away and destroying it are not neighbours. A bot-to-bot chat has
          no archive: the server refuses one, because the chat reappears the
          moment the two bots speak again. */}
      {!isBotChat && (
        <button
          onClick={() => {
            onArchive(group);
            onClose();
          }}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70"
        >
          <Archive size={16} className="text-ink-secondary" />
          Archive
        </button>
      )}
      <button
        onClick={() => {
          if (group) onRequestDelete(group);
          onClose();
        }}
        className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-danger hover:bg-raised/70"
      >
        <Trash2 size={16} />
        {`Delete ${noun}`}
      </button>
    </div>,
    document.body,
  );
}

/** Move-to-section popover: existing sections as chips (checkmark on the
 * target's current one), a create field, and a remove action. Serves bots
 * and channels alike — the caller supplies the assignment. Mirrors the
 * context menu's fixed positioning + dismiss-on-outside-click contract. */
export function SectionPicker({
  current,
  anchor,
  onClose,
  onAssign,
  allowCreate = true,
}: {
  /** false for a project: it may join an existing team but never invent one */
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
  const placed = useAnchoredMenu<HTMLDivElement>(anchor);
  const focus = useMenuFocus(placed.ref);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-section-picker]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !imeComposing(e) && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  // Hidden bots can carry a stale assignment; don't offer it as a context.
  // Channels and bots share one namespace, so Work or Personal can hold both.
  const sections = existingTeams(state.bots, state.groups);

  const assign = (section: string) => {
    onAssign(section);
    onClose();
  };

  return (
    <div
      data-section-picker
      {...focus}
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[236px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-2 shadow-2xl shadow-black/60"
    >
      <div className="px-3.5 pb-1 text-[10px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
        Move to team
      </div>
      {sections.length > 0 && (
        <div className="flex flex-col gap-0.5 px-1.5 py-1">
          {sections.map((section) => (
            <button
              key={section}
              onClick={() => assign(section)}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px]",
                section === current ? "bg-raised text-ink" : "text-ink hover:bg-raised/70",
              )}
            >
              <span className="truncate">{section}</span>
              {section === current && <Check size={14} className="shrink-0 text-accent" />}
            </button>
          ))}
        </div>
      )}
      {allowCreate && (
      <form
        className="flex items-center gap-1.5 px-2.5 py-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!trimmed || trimmed.length > 60) return;
          assign(trimmed);
        }}
      >
        <input
          autoFocus
          data-menu-item=""
          maxLength={60}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="New team name…"
          aria-label="New team name"
          className="w-full rounded-lg bg-raised/70 px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        <button
          type="submit"
          disabled={!trimmed || trimmed.length > 60}
          className={cn(
            "shrink-0 rounded-lg px-2.5 py-1.5 text-[12px] font-medium",
            trimmed ? "bg-accent text-panel" : "bg-raised/70 text-ink-secondary",
          )}
        >
          Add
        </button>
      </form>
      )}
      {current && (
        <>
          <div className="mx-2 my-1 border-t border-hairline/40" />
          <button
            onClick={() => assign("")}
            className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[13px] text-danger hover:bg-raised/70"
          >
            <FolderMinus size={15} />
            Remove from team
          </button>
        </>
      )}
    </div>
  );
}

/** The + menu. Every create action starts with "New" and names what it makes;
 * the two things that are not creating sit below a line. */
export function SidebarCreateMenu({
  archivedCount,
  archivedChannelCount = 0,
  onNewChat,
  onNewBot,
  onNewTeam,
  onNewChannel,
  onNewProject,
  showNewProject = true,
  onExport,
  onArchived,
  onArchivedChannels,
  onBrowseTemplates,
}: {
  archivedCount: number;
  archivedChannelCount?: number;
  /** Opens the bot picker that starts a fresh chat with any bot. */
  onNewChat?: () => void;
  /** Opens the New Bot chooser (a template, or start blank). */
  onNewBot: () => void;
  /** Opens the New Team chooser (a template, or pick from my bots). */
  onNewTeam: () => void;
  onNewChannel: () => void;
  /** Required, not optional. A "+ New" menu that can be built without the
   *  project item is a menu that will quietly lose it: the two belong
   *  together, because a project IS a channel and the choice between them is
   *  the whole point of offering both here. */
  onNewProject: () => void;
  showNewProject?: boolean;
  onExport: () => void;
  onArchived: () => void;
  onArchivedChannels?: () => void;
  /** The template library: every team and bot template in one place. */
  onBrowseTemplates?: () => void;
}) {
  const row = "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink hover:bg-raised/70";
  return (
    <>
      {onNewChat && <button autoFocus onClick={onNewChat} className={row}>
        <MessageSquarePlus size={16} className="text-ink-secondary" />
        {t("nav.newChat")}
      </button>}
      <button autoFocus={!onNewChat} onClick={onNewBot} className={row}>
        <BotIcon size={16} className="text-ink-secondary" />
        New Bot
      </button>
      <button onClick={onNewTeam} className={row}>
        <Network size={16} className="text-ink-secondary" />
        New Team
      </button>
      {/* Two ways to start something with bots in it, and one line each
          saying which is which. A channel is where you talk; a project is a
          channel that also knows what it is for. */}
      <button onClick={onNewChannel} className={`${row} items-start`}>
        <Users size={16} className="mt-0.5 text-ink-secondary" />
        <span className="flex flex-col">
          New Channel
          <span className="text-[12px] text-ink-secondary">A chat with some bots.</span>
        </span>
      </button>
      {showNewProject && <button onClick={onNewProject} className={`${row} items-start`}>
        <Target size={16} className="mt-0.5 shrink-0 text-ink-secondary" />
        <span className="flex flex-col">
          New Project
          <span className="text-[12px] text-ink-secondary">A place for work, files and chat. A goal is optional.</span>
        </span>
      </button>}
      <div role="separator" className="mx-2 my-1 border-t border-hairline/40" />
      {onBrowseTemplates && <button onClick={onBrowseTemplates} className={row}>
        <LayoutTemplate size={16} className="text-ink-secondary" />
        {t("nav.browseTemplates")}
      </button>}
      <button onClick={onExport} className={row}>
        <ArrowDownToLine size={16} className="text-ink-secondary" />
        Export bots…
      </button>
      {archivedCount > 0 && (
        <button onClick={onArchived} className={row}>
          <Archive size={16} className="text-ink-secondary" />
          <span className="flex-1">Archived bots</span>
          <span className="text-[11.5px] text-ink-secondary">{archivedCount}</span>
        </button>
      )}
      {archivedChannelCount > 0 && onArchivedChannels && (
        <button onClick={onArchivedChannels} className={row}>
          <Archive size={16} className="text-ink-secondary" />
          <span className="flex-1">Archived channels</span>
          <span className="text-[11.5px] text-ink-secondary">{archivedChannelCount}</span>
        </button>
      )}
    </>
  );
}

/** Why this bot cannot be archived right now, or undefined when it can. Both roles are blocked from archiving (a team with no
 * lead is the state `create_bot` refuses to add to), but the reason has to name the role being blocked: a team leader was told
 * to choose another Chief of Staff, which is neither what happened nor something it would fix. The row menu uses this. */
export function archiveRefusal(bot: Bot, visibleBotCount: number): string | undefined {
  const role = botRole(bot);
  if (role === "chief") return "Choose another Chief of Staff first";
  if (role === "leader") return `Choose another lead for ${bot.section?.trim() || "this team"} first`;
  if (visibleBotCount <= 1) return "Keep at least one active bot";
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
  // Measured and kept inside the window. A fixed height guess put Archive and
  // Delete below the bottom edge for a row in the lower half of the sidebar.
  const placed = useAnchoredMenu<HTMLDivElement>(menu);
  const focus = useMenuFocus(placed.ref);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-bot-menu]")) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !imeComposing(e) && onClose();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  if (!bot) return null;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const canCoordinate = engine?.capabilities?.agentsMcp === true;
  const visibleBotCount = state.bots.filter((candidate) => !candidate.hidden).length;
  const role = botRole(bot);
  const archiveHint = archiveRefusal(bot, visibleBotCount);
  const archiveBlocked = archiveHint !== undefined;
  const item = (
    icon: React.ReactNode,
    label: string,
    onClick?: () => void,
    opts?: { danger?: boolean; disabled?: boolean; hint?: string },
  ) => (
    <button
      key={label}
      role="menuitem"
      disabled={opts?.disabled}
      onClick={() => {
        onClick?.();
        onClose();
      }}
      title={opts?.hint}
      className={cn(
        "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px]",
        opts?.danger ? "text-danger" : "text-ink",
        opts?.disabled ? "cursor-default opacity-40" : "hover:bg-raised/70",
      )}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
  const divider = (key: string) => <div key={key} role="separator" className="mx-2 my-1 border-t border-hairline/40" />;
  return (
    <div
      data-bot-menu
      role="menu"
      aria-label={`Actions for ${bot.name}`}
      {...focus}
      ref={placed.ref}
      style={placed.style}
      className="fixed z-40 w-[228px] overflow-y-auto overflow-x-hidden overscroll-contain rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      {[
        // By id: the chat behind stays where it is and nothing is marked read.
        item(<SlidersHorizontal size={16} className="shrink-0 text-ink-secondary" />, `${bot.name}'s settings`, () =>
          dispatch({ type: "toggleSettings", open: true, botId: bot.id }),
        ),
        <PinToEdgeMenuItem key="pin-to-edge" botId={bot.id} onPinned={onClose}
          onError={message => dispatch({ type: "error", message })} />,
        item(
          bot.pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />,
          bot.pinned ? "Unpin" : "Pin",
          () => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } }),
        ),
        // Named for the role this bot actually holds. It used to say "Remove
        // Chief of Staff" on a team leader, because it read `chiefOfStaff`
        // raw — the field is true for both roles and `chiefScope` is what
        // separates them. `botRole()` is the only thing allowed to make that
        // call, here as everywhere else.
        //
        // The patch goes through `botRolePatch()` rather than a bare flag
        // flip. A bare `chiefOfStaff: true` states one of three fields and
        // leaves the other two to whatever the record already carried, which
        // is how a bot ends up flagged as leading something with no tier
        // saying what.
        item(
          role === "chief" ? (
            <Crown size={16} className="text-accent" />
          ) : (
            <Users size={16} className={role === "leader" ? "text-ink" : "text-ink-secondary"} />
          ),
          role === "chief" || role === "leader"
            ? `Remove ${BOT_ROLE_TITLE[role]}`
            : "Make Team leader",
          // CHIEF-TRANSFER D1: the workspace Chief is never demoted from here; the same sheet as "Choose new Chief" opens and no PATCH is sent
          role === "chief"
            ? () => openChiefTransfer({ from: bot.id, source: "sidebar" })
            : () =>
              dispatch({
                type: "updateBot",
                botId: bot.id,
                patch:
                  role === "leader"
                    ? botRolePatch("member")
                    : botRolePatch("leader"),
              }),
          {
            disabled: leadershipPromotionBlocked(role, canCoordinate),
            hint: leadershipPromotionBlocked(role, canCoordinate) ? LEADERSHIP_BLOCKED_HINT : undefined,
          },
        ),
        item(<FolderPlus size={16} className="text-ink-secondary" />, "Move to team…", () => {
          onClose();
          onMoveToSection(bot.id);
        }),
        item(<BellDot size={16} className="text-ink-secondary" />, "Mark as Unread", () =>
          dispatch({ type: "markUnread", botId: bot.id }),
        ),
        item(<CheckCheck size={16} className="text-ink-secondary" />, t("sidebar.markAllRead"), () => {
          void markBotRead(bot, (threadId) => api(`/api/bots/${bot.id}/read`, { method: "POST", body: JSON.stringify({ threadId }) })).then((out) => {
            if (out.failed) dispatch({ type: "error", message: t("sidebar.markAllReadFailed") });
          });
        }, { disabled: botUnreadThreadIds(bot).length === 0 }),
        ...(snoozable && onSnooze ? [item(<BellOff size={16} className="text-ink-secondary" />, "Snooze…", () => onSnooze(bot))] : []),
        divider("d1"),
        // Straight to this bot's window, picker open: finding a skill never
        // means leaving the bot you are adding it to.
        item(<BookOpen size={16} className="text-ink-secondary" />, "Add a skill", () => {
          dispatch({ type: "select", id: bot.id });
          dispatch({ type: "toggleSettings", open: true, intent: { section: "skills", addSkill: true } });
        }),
        item(<Copy size={16} className="text-ink-secondary" />, "Duplicate", () =>
          dispatch({ type: "duplicateBot", botId: bot.id }),
        ),
        divider("d2"),
        item(<ClipboardCopy size={16} className="text-ink-secondary" />, "Copy conversation ID", () => {
          void copyOrReport(bot.threadId, (message) => raiseTransientError(dispatch, message));
        }),
        divider("d3"),
        item(bot.sidebarHidden ? <Eye size={16} /> : <EyeOff size={16} />,
          bot.sidebarHidden ? "Restore to sidebar" : "Hide from sidebar", () => onToggleHidden(bot)),
        // CHIEF-TRANSFER D1: the workspace Chief gets a way forward instead of a disabled Archive: the same sheet the role control opens
        role === "chief" ? (
          <div key="chief-archive-hint" data-chief-archive-hint className="px-3.5 py-2 text-[13px]">
            <div className="font-medium text-ink">Choose a new Chief first.</div>
            <div className="mt-0.5 text-ink-secondary">{bot.name} runs the workspace. Hand the role over, then you can archive it.</div>
            <button
              type="button"
              role="menuitem"
              className="mt-1.5 rounded-lg border border-hairline/50 px-2.5 py-1.5 text-[13px] text-ink hover:bg-raised"
              onClick={() => { openChiefTransfer({ from: bot.id, source: "archive" }); onClose(); }}
            >
              Choose new Chief
            </button>
          </div>
        ) : item(
          <Archive size={16} className="text-ink-secondary" />,
          "Archive",
          () => onArchive(bot),
          {
            disabled: archiveBlocked,
            hint: archiveHint,
          },
        ),
        item(<Trash2 size={16} />, "Delete", () => onRequestDelete(bot), {
          danger: true,
        }),
      ]}
    </div>
  );
}

/** A row's menu takes the focus when it opens, by whatever key or pointer, so that the arrows and Enter act in it and not on
 *  the list behind it. Closing it, or choosing, first gives the focus back to where it was. */
function useMenuFocus(ref: RefObject<HTMLDivElement | null>) {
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
