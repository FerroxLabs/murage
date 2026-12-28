// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Archived bots and Archived channels: the two windows the sidebar opens from its list, moved out of Sidebar.tsx in 1.0.28
// so they load when they open, not with the first paint.
import { useRef, useState } from "react";
import { Ellipsis, Target, Trash2, Users, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { Menu, MenuRow } from "./ui/Menu";
import { Button, IconButton } from "./ui/Button";
import { Row, Rows, Lead } from "./ui/Row";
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
import { botDeleteFacts } from "./Sidebar";
import { BOX_FRAME, BoxBody, BoxHead, BoxFoot } from "./ui/BoxShell";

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

const archivedBotName = (bot: Bot) => bot.title ? `${bot.name} (${bot.title})` : bot.name;

/** One line per bot, so the person can read every name before confirming. */
export function archivedBotsDeleteItems(bots: Bot[]): string[] {
  return bots.map((bot) => {
    const conversations = Math.max(1, taskCount(bot));
    return `${archivedBotName(bot)}: ${conversations} ${conversations === 1 ? "conversation" : "conversations"}`;
  });
}

/** The phrase typed to confirm a bulk delete: the count, so it cannot be
 * typed from muscle memory for a different list. */
export const archivedBotsDeletePhrase = (count: number) => t("ux.face-g2.archive.phrase", { n: count });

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
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="archived-bots-title" tabIndex={-1}
        className={`${BOX_FRAME} lk-dialog w-full max-w-[560px] max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))]`} data-size="560">
        <BoxHead className="lk-dialog-head">
          <h2 className="lk-dialog-title" id="archived-bots-title">{t("ux.face-g2.archive.bots")}</h2>
          {bots.length > 1 && <Button disabled={working} onClick={() => void restoreAll()}>{t("ux.face-g2.archive.all")}</Button>}
          <IconButton icon={X} name={t("projects.dialog.closeTitled", { title: t("ux.face-g2.archive.bots") })} disabled={working} onClick={onClose} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <p className="text-ink-secondary">{t("ux.face-g2.archive.info")}</p>
          <Rows>
            {bots.map(bot => {
              const n = Math.max(1, taskCount(bot));
              const name = archivedBotName(bot);
              const more = t("ux.face-g2.archive.more", { name });
              return <Row key={bot.id} wrap title={name} lead={<BotAvatar bot={bot} state="happy" size={36} animated={false} />}
                meta={`${t("ux.face-g2.archive.label")} · ${t(n === 1 ? "ux.face-g2.delete.one" : "ux.face-g2.delete.many", { n })}`}
                actions={<>
                  <Button disabled={working} onClick={() => void restore(bot)}>{t("ux.face-g2.toast.restore")}</Button>
                  <Menu label={more} title={name}
                    trigger={props => <IconButton {...props} icon={Ellipsis} disabled={working} name={more} />}>
                    <MenuRow danger icon={Trash2} label={t("ux.face-g2.menu.delete")} onSelect={() => setPendingDelete([bot])} />
                  </Menu>
                </>} />;
            })}
          </Rows>
          {error && <p role="alert" className="text-danger">{error}</p>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <span className="mr-auto text-ink-secondary">{t("ux.face-g2.archive.count", { n: bots.length })}</span>
          {bots.length > 1 && <Button kind="danger" disabled={working} onClick={() => setPendingDelete(bots)}
            aria-label={t("ux.face-g2.archive.deleteNamed", { n: bots.length })}>{t("ux.face-g2.archive.deleteAll")}</Button>}
          <Button disabled={working} onClick={onClose}>{t("ux.face-g2.done")}</Button>
        </BoxFoot>
      </div>
      {pendingDelete && pendingDelete.length === 1 && (
        <ConfirmDelete
          name={pendingDelete[0]!.name}
          kind={t("ux.face-g2.delete.bot")}
          preview={{ botId: pendingDelete[0]!.id }}
          facts={botDeleteFacts(pendingDelete[0]!, groups)}
          lead={t("ux.face-g2.delete.lead", { name: archivedBotName(pendingDelete[0]!), kind: t("ux.face-g2.delete.bot") })}
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => void deleteBots(pendingDelete, options?.emailConfirm)}
        />
      )}
      {pendingDelete && pendingDelete.length > 1 && (
        <ConfirmDelete
          title={t("ux.face-g2.archive.title", { n: pendingDelete.length })}
          name={archivedBotsDeletePhrase(pendingDelete.length)}
          kind={t("ux.face-g2.archive.kind", { n: pendingDelete.length })}
          detail={archivedBotsDeleteDetail(pendingDelete, groups)}
          items={archivedBotsDeleteItems(pendingDelete)}
          extraLine={t("ux.face-g2.archive.email")}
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
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="archived-channels-title" tabIndex={-1}
        className={`${BOX_FRAME} lk-dialog w-full max-w-[560px] max-h-[min(680px,calc(var(--vvh,100dvh)-2rem))]`} data-size="560">
        <BoxHead className="lk-dialog-head">
          <h2 className="lk-dialog-title" id="archived-channels-title">{t("ux.face-g2.archive.channels")}</h2>
          {groups.length > 1 && <Button disabled={working} onClick={() => void restoreAll()}>{t("ux.face-g2.archive.all")}</Button>}
          <IconButton icon={X} name={t("projects.dialog.closeTitled", { title: t("ux.face-g2.archive.channels") })} disabled={working} onClick={onClose} />
        </BoxHead>
        <BoxBody className="lk-dialog-body">
          <p className="mb-3 text-ink-secondary">{t("ux.face-g2.archive.channelNote")}</p>
          <Rows>
            {groups.map(group => <Row key={group.id} title={group.name} meta={heldMessageCount(group)}
              lead={<Lead icon={conversationNoun(group) === "project" ? Target : Users} />}
              actions={<>
                <Button disabled={working} onClick={() => void restore(group)}>{t("ux.face-g2.toast.restore")}</Button>
                <Button kind="danger" disabled={working} onClick={() => setPendingDelete(group)}>{t("ux.face-g2.menu.delete")}</Button>
              </>} />)}
          </Rows>
          {error && <p role="alert" className="text-danger">{error}</p>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          <span className="mr-auto text-ink-secondary">{t("ux.face-g2.archive.count", { n: groups.length })}</span>
          <Button disabled={working} onClick={onClose}>{t("ux.face-g2.done")}</Button>
        </BoxFoot>
      </div>
      {pendingDelete && (
        <ConfirmDelete
          name={pendingDelete.name}
          kind={t(`ux.face-g2.menu.${conversationNoun(pendingDelete)}`)}
          preview={{ groupId: pendingDelete.id }}
          detail={t("ux.face-g2.delete.roomDetail")}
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
