// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Archived bots and Archived channels: the two windows the sidebar opens from its list, moved out of Sidebar.tsx in 1.0.28
// so they load when they open, not with the first paint.
import { useRef, useState } from "react";
import { Loader2, Target, Trash2, Users, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { conversationNoun } from "@/lib/conversation-noun";
import { useFocusTrap } from "@/lib/focus-trap";
import { hiddenPatchFrom } from "@/lib/record-numbers";
import { taskCount } from "@/lib/task-window";
import { fromAnswer } from "@/state/answer-tag";
import { newDeleteAttempt } from "@/state/page-intent";
import { api, useStore, type Bot, type DeleteOutcome, type Group } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { ConfirmDelete } from "./ConfirmDelete";
import { LayerSurface } from "./LayerSurface";
import type { LoadedLayerProps } from "./LazyOverlay";
import { archivedBotDeleteDetail } from "./Sidebar";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";

/** The bulk form of archivedBotDeleteDetail. The names go in the dialog's own list
 * (archivedBotsDeleteItems), so this paragraph carries the totals and the
 * rule for a bot that cannot be deleted right now. */
export function archivedBotsDeleteDetail(bots: Bot[], groups: Group[]): string {
  const conversations = bots.reduce((sum, bot) => sum + Math.max(1, taskCount(bot)), 0);
  const channels = new Set(
    groups.filter((group) => !group.dm && bots.some((bot) => group.memberIds.includes(bot.id))).map((group) => group.id),
  );
  const kept = channels.size
    ? ` Kept: ${channels.size === 1 ? "the 1 channel" : `all ${channels.size} channels`} they were in, with every message said there.`
    : " None of them was in a channel, so nothing else changes.";
  return `Permanently deletes these ${bots.length} archived bots and their ${conversations} conversations, plus their files, memory, routines and skills. There is no undo and nothing to restore from.${kept} A bot that is busy, or was restored on another device meanwhile, is left alone and named afterwards.`;
}

/** Bulk delete never reads or sends an address. The Bot record carries no email field, so the line is always shown. */
export const ARCHIVED_BULK_EMAIL_LINE = "Their email addresses stay until you choose Keep or Remove in Settings.";

/** One line per bot, so the person can read every name before confirming. */
export function archivedBotsDeleteItems(bots: Bot[]): string[] {
  return bots.map((bot) => {
    const conversations = Math.max(1, taskCount(bot));
    return `${bot.name}${bot.title ? ` (${bot.title})` : ""}: ${conversations} ${conversations === 1 ? "conversation" : "conversations"}`;
  });
}

/** The phrase typed to confirm a bulk delete: the count, so it cannot be
 * typed from muscle memory for a different list. */
export const archivedBotsDeletePhrase = (count: number) => `delete ${count} bots`;

export function ArchivedBotsPanel({
  layerLifecycle,
  bots,
  groups,
  onClose,
  onRestored,
  onDeleted,
}: {
  layerLifecycle?: LoadedLayerProps;
  bots: Bot[];
  groups: Group[];
  onClose: () => void;
  onRestored: (message: string) => void;
  onDeleted: (message: string) => void;
}) {
  const { dispatch } = useStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Confirmation state lives here, like the sidebar's own, because the row
  // that asked for it must stay mounted underneath the dialog.
  const [pendingDelete, setPendingDelete] = useState<Bot[] | null>(null);
  const [error, setError] = useState("");
  const working = Boolean(busyId) || restoringAll || deleting;


  const restore = async (bot: Bot) => {
    setBusyId(bot.id);
    setError("");
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      onRestored(`${bot.name} restored`);
      if (bots.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const restoreAll = async () => {
    setRestoringAll(true);
    setError("");
    try {
      const responses = await Promise.all(
        bots.map((bot) =>
          api(`/api/bots/${bot.id}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: false }),
          }),
        ),
      );
      for (const response of responses) dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
      const first = bots[0];
      if (first) dispatch({ type: "select", id: first.id });
      onRestored(`${bots.length} ${bots.length === 1 ? "bot" : "bots"} restored`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRestoringAll(false);
    }
  };

  // One bot at a time, in order, each its own server-side transaction with
  // the archived precondition. A refusal (busy, restored elsewhere) stops
  // nothing else and is reported by name; a success drops the bot from
  // state at once rather than waiting on the SSE frame that also carries it.
  const deleteBots = async (targets: Bot[], emailConfirm?: string) => {
    setPendingDelete(null);
    setDeleting(true);
    setError("");
    let deleted = 0;
    const refused: string[] = [];
    for (const bot of targets) {
      // The store's Delete (pending, retried until the server answers, settled by its own attempt); the list waits for each outcome.
      const result = await new Promise<DeleteOutcome>((resolve) => dispatch({ type: "deleteBot", source: "local", botId: bot.id, attempt: newDeleteAttempt(), archived: true, ...(emailConfirm !== undefined ? { emailConfirm } : {}), ...(targets.length > 1 ? { bulk: true } : {}), onSettled: resolve }));
      if (result.outcome === "deleted") deleted += 1;
      else refused.push(`${bot.name}: ${result.error ?? "Not deleted."}`);
    }
    setDeleting(false);
    if (deleted) onDeleted(`${deleted === 1 ? (targets.length === 1 ? `${targets[0]!.name} deleted` : "1 bot deleted") : `${deleted} bots deleted`}`);
    if (refused.length) {
      setError(`${refused.length === 1 ? "Not deleted" : `${refused.length} not deleted`}: ${refused.join("; ")}`);
    } else if (deleted === bots.length) {
      onClose();
    }
  };

  const layer = useFocusTrap(dialogRef, true, { name: "archived-bots", kind: "dialog", initialFocus: null, onEscape: () => { if (!working && !pendingDelete) onClose(); }, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(event) => event.target === event.currentTarget && !working && !pendingDelete && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-bots-title"
        tabIndex={-1}
        className={cn(BOX_FRAME, "animate-pop-in max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))] w-full max-w-[760px] rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none")}
      >
        <BoxHead className="items-start gap-4 px-6 pb-4 pt-6 sm:px-8 sm:pt-7">
          <div>
            <h2 id="archived-bots-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">Archived bots</h2>
            <p className="mt-1 text-[13px] text-ink-secondary">Conversations are kept until you choose to delete a bot.</p>
          </div>
          <div className="flex items-center gap-1">
            {bots.length > 1 && (
              <button
                onClick={() => void restoreAll()}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
              >
                {restoringAll && <Loader2 size={13} className="animate-spin" />}
                Restore all
              </button>
            )}
            {bots.length > 1 && (
              <button
                onClick={() => setPendingDelete(bots)}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[12.5px] text-danger hover:bg-danger/10 disabled:opacity-40"
              >
                {deleting && <Loader2 size={13} className="animate-spin" />}
                Delete all {bots.length}
              </button>
            )}
            <button
              onClick={onClose}
              disabled={working}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label="Close archived bots"
            >
              <X size={21} />
            </button>
          </div>
        </BoxHead>
        <BoxBody className="px-6 pb-7 pt-3 sm:px-8">
          <div className="mb-3 text-[12px] font-medium text-ink-secondary">{bots.length} archived</div>
          <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
            {bots.map((bot) => (
              <div key={bot.id} className="flex min-h-[82px] items-center gap-3 border-b border-hairline/35 px-1 py-3">
                <BotAvatar bot={bot} state="happy" size={42} animated={false} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-medium text-ink">{bot.name}</div>
                  <div className="mt-0.5 truncate text-[12.5px] text-ink-secondary">{bot.title || "Bot"}</div>
                </div>
                <button
                  onClick={() => void restore(bot)}
                  disabled={working}
                  className="flex min-w-[78px] items-center justify-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === bot.id && <Loader2 size={13} className="animate-spin" />}
                  Restore
                </button>
                <button
                  onClick={() => setPendingDelete([bot])}
                  disabled={working}
                  aria-label={`Delete ${bot.name}`}
                  title="Delete permanently"
                  className="flex size-9 items-center justify-center rounded-full text-ink-secondary hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
          {error && <div role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{error}</div>}
        </BoxBody>
      </div>
      {pendingDelete && pendingDelete.length === 1 && (
        <ConfirmDelete
          name={pendingDelete[0]!.name}
          kind="bot"
          preview={{ botId: pendingDelete[0]!.id }}
          detail={archivedBotDeleteDetail(pendingDelete[0]!, groups)}
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => void deleteBots(pendingDelete, options?.emailConfirm)}
        />
      )}
      {pendingDelete && pendingDelete.length > 1 && (
        <ConfirmDelete
          title={`Delete all ${pendingDelete.length} archived bots?`}
          name={archivedBotsDeletePhrase(pendingDelete.length)}
          kind={`${pendingDelete.length} archived bots`}
          detail={archivedBotsDeleteDetail(pendingDelete, groups)}
          items={archivedBotsDeleteItems(pendingDelete)}
          extraLine={ARCHIVED_BULK_EMAIL_LINE}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => void deleteBots(pendingDelete)}
        />
      )}
    </div></LayerSurface>;
}

/** One line per archived channel, so the person can read every name before
 * confirming a bulk delete. Mirrors archivedBotsDeleteItems. */
export function archivedChannelsDeleteItems(groups: Group[]): string[] {
  return groups.map((group) => `${group.name}: ${heldMessageCount(group)}`);
}

/** "N messages" for a channel: the count the roster sent (`messagesTotal`). Without one, this client holds a page of a long channel
 * (upstream #1527), so the held count is a floor, and says so. */
function heldMessageCount(group: Group): string {
  if (group.messagesTotal !== undefined) return `${group.messagesTotal} ${group.messagesTotal === 1 ? "message" : "messages"}`;
  const held = group.messages.length;
  return `${held}${group.hasMore ? "+" : ""} ${held === 1 && !group.hasMore ? "message" : "messages"}`;
}

/** The way back from Archive, mirroring Archived bots: the same dialog, the
 * same Restore, the same promise that nothing was thrown away. A channel
 * archived by mistake must never feel like a channel that is gone. */
export function ArchivedChannelsPanel({
  layerLifecycle,
  groups,
  onClose,
  onRestored,
}: {
  layerLifecycle?: LoadedLayerProps;
  groups: Group[];
  onClose: () => void;
  onRestored: (message: string) => void;
}) {
  const { dispatch } = useStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Group | null>(null);
  const [error, setError] = useState("");
  const working = Boolean(busyId) || restoringAll;


  const restore = async (group: Group) => {
    setBusyId(group.id);
    setError("");
    try {
      const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
      dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      dispatch({ type: "select", id: group.id });
      onRestored(`${group.name} is back`);
      if (groups.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const restoreAll = async () => {
    setRestoringAll(true);
    setError("");
    try {
      for (const group of groups) {
        const response = await api(`/api/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
        dispatch({ type: "groupPatched", origin: fromAnswer(response.group ?? response), group: hiddenPatchFrom(group.id, response.group) });
      }
      const first = groups[0];
      if (first) dispatch({ type: "select", id: first.id });
      onRestored(`${groups.length} ${groups.length === 1 ? "channel" : "channels"} are back`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRestoringAll(false);
    }
  };

  const layer = useFocusTrap(dialogRef, true, { name: "archived-channels", kind: "dialog", initialFocus: null, onEscape: () => { if (!working && !pendingDelete) onClose(); }, returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  return <LayerSurface handle={layer}><div
      className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/55 p-4"
      onMouseDown={(event) => event.target === event.currentTarget && !working && !pendingDelete && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-channels-title"
        tabIndex={-1}
        className={cn(BOX_FRAME, "animate-pop-in max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))] w-full max-w-[640px] rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none")}
      >
        <BoxHead className="items-start gap-4 px-6 pb-4 pt-6">
          <div>
            <h2 id="archived-channels-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">
              Archived channels
            </h2>
            <p className="mt-1 text-[13px] text-ink-secondary">Every message is still here. Restore one and it comes straight back.</p>
          </div>
          <div className="flex items-center gap-1">
            {groups.length > 1 && (
              <button
                onClick={() => void restoreAll()}
                disabled={working}
                className="flex items-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
              >
                {restoringAll && <Loader2 size={13} className="animate-spin" />}
                Restore all
              </button>
            )}
            <button
              onClick={onClose}
              disabled={working}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label="Close archived channels"
            >
              <X size={21} />
            </button>
          </div>
        </BoxHead>
        <BoxBody className="px-6 pb-6">
          {error && (
            <p role="alert" className="mb-3 text-[13px] text-danger">
              {error}
            </p>
          )}
          {!groups.length && <p className="text-[13px] text-ink-secondary">Nothing is filed away.</p>}
          <div className="flex flex-col gap-1">
            {groups.map((group) => (
              <div key={group.id} className="flex items-center gap-3 rounded-xl border border-hairline/40 px-3 py-2.5">
                {/* Through the one predicate, like the sidebar row and the
                    context menu. Two call sites here still tested
                    `channelProject` by hand, which is the drift that put
                    "Delete Channel" on a project in the first place. */}
                {conversationNoun(group) === "project" ? (
                  <Target size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                ) : (
                  <Users size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14.5px] text-ink">{group.name}</span>
                  <span className="block truncate text-[12px] text-ink-secondary">
                    {heldMessageCount(group)}
                  </span>
                </span>
                <button
                  onClick={() => void restore(group)}
                  disabled={working}
                  className="flex items-center gap-1.5 rounded-lg bg-raised px-3 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === group.id && <Loader2 size={13} className="animate-spin" />}
                  Restore
                </button>
                <button
                  onClick={() => setPendingDelete(group)}
                  disabled={working}
                  className="rounded-lg px-3 py-2 text-[12.5px] text-danger hover:bg-danger/10 disabled:opacity-40"
                >
                  Delete
                </button>
              </div>
            ))}
          </div>
        </BoxBody>
      </div>
      {pendingDelete && (
        <ConfirmDelete
          name={pendingDelete.name}
          kind={conversationNoun(pendingDelete)}
          preview={{ groupId: pendingDelete.id }}
          detail={`Every message in ${pendingDelete.name} goes with it. The bots stay.`}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const target = pendingDelete;
            setPendingDelete(null);
            dispatch({ type: "deleteGroup", groupId: target.id });
            if (groups.length === 1) onClose();
          }}
        />
      )}
    </div></LayerSurface>;
}
