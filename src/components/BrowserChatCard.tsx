// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The chat's browser card (DESIGN browser-1028 1.1): what the bot needs, in its own voice, and the one press that does it.
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { api, useStore, useStoreSnapshot, viewedTaskBot, type AppState, type Bot, type HelpSendReceipt } from "@/state/store";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { t } from "@/lib/browser-words";
import { readComposerDraft, subscribeDraftHeld } from "@/lib/drafts";
import { isPhoneClient } from "@/lib/phone-client";
import { knownSurface } from "@/lib/surface";
import { composerReferenceTarget, subscribeComposerReferenceTargets } from "@/lib/image-reference";
import { isCloudHome } from "@/lib/cloud-workspace";
import { useChatBrowser } from "@/lib/use-chat-browser";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import { ConnectChromeSteps } from "./ConnectChromeSteps";
import { BotAvatar } from "./Avatar";
import { startChatAgain, switchBrowserNow } from "./BrowsesWith";
import { browserFailure } from "../../shared/browser-choice-eligibility";
import { recordedBrowserState, type ChatBrowserState } from "../../shared/browser-chat-state";

export const browserPrimary = "inline-flex min-h-[34px] max-w-full items-center justify-center rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-semibold text-accent-ink disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
export const browserPlain = "inline-flex min-h-[34px] max-w-full items-center justify-center rounded-lg border border-hairline bg-control px-3.5 py-1.5 text-[13px] font-medium text-ink disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";

export type GoOn = { cardId: string; groupId?: string; now: boolean };

/** Murage's own sentence for a refused press; a refused Resume names its reason by key. */
export const browserPressError = (cause: unknown): string => {
  const key = (cause as { body?: { errorKey?: string } })?.body?.errorKey;
  return key ? t(key as Parameters<typeof t>[0]) : cause instanceof Error ? cause.message : String(cause);
};
export async function resumeBrowserTask(botId: string, task: { bindingId: string; generation?: number }): Promise<string> {
  const result = await api(`/api/bots/${encodeURIComponent(botId)}/browser-extension`, { method: "POST", body: JSON.stringify({ action: "resume", bindingId: task.bindingId, generation: task.generation }) }) as { code?: string };
  return result?.code === "resume_unconfirmed" ? t("browserExt.resume.unconfirmed") : "";
}

export function BrowserChatCard({ bot, code, threadId, live, goOn }: { bot: Bot; code: string; threadId: string; live: boolean; goOn?: GoOn }) {
  const { state, dispatch } = useStore();
  const snapshot = useStoreSnapshot();
  const browser = useChatBrowser(bot, threadId, live);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false), [note, setNote] = useState(""), [error, setError] = useState("");
  const phone = isPhoneClient() || knownSurface() === "remote";
  const name = bot.name, recorded = recordedBrowserState(code) ?? "unknown";
  const read = browser.state;
  // A task list that is full or an extension that needs its update is seen in no status: only a live task in this chat ends that card.
  const unseen = recorded === "unknown" && read.kind === "ready" && !read.direct && !read.task;
  const kind: ChatBrowserState["kind"] = !live || unseen || read.kind === "unknown" ? recorded : read.kind;
  const own = live && read.kind === "own";
  const today = browserFailure(code, name);
  const sentence = (): string => {
    switch (kind) {
      case "offline": return t("browser.chat.card.offline");
      case "closed": return t("browser.chat.card.closed");
      // Chrome is said to wait only while it does; before that the owner's press makes it ask.
      case "allow": return read.kind === "allow" && read.asked ? t("browser.chat.card.allow") : [t("browser.chat.card.notLetIn"), live && t("browser.chat.act.pressConnect")].filter(Boolean).join(" ");
      case "choose": return t("browser.chat.card.choose");
      case "setup": return t("browser.chat.card.setup");
      case "stopped": return t("browser.chat.card.stopped");
      case "paused": return [t("browser.chat.card.paused"), ...((read.kind === "paused" ? read.cut : code === "connection_lost" || code === "uncertain") ? [t("browser.chat.card.cut")] : [])].join(" ");
      case "handoff": return t("browser.cause.handoff.message");
      case "debugging": return [t("browser.chat.card.notLetIn"), live && t("browser.chat.act.pressConnectSwitch")].filter(Boolean).join(" ");
      case "switching": return read.kind === "switching" && read.paused || read.kind !== "switching" && code === "switch_paused" ? t("browser.server.browser-mode-transition.4", { value0: name })
        : read.kind === "switching" && read.to === "builtin" ? t("browser.queued", { name }) : t("browser.chat.card.switching");
      case "ready": return t("browser.chat.card.ready");
      default: return t(today.messageKey, { name, value0: name });
    }
  };
  const press = (work: () => Promise<string | void>) => () => {
    setPending(true); setNote(""); setError("");
    void work().then(said => setNote(said ?? ""), cause => setError(browserPressError(cause))).finally(() => { setPending(false); browser.refresh(); });
  };
  const openTab = () => { writeComputerPanelView(bot.id, "browser"); dispatch({ type: "select", id: bot.id }); dispatch({ type: "toggleComputer", open: true }); };
  const button = (label: string, onClick: () => void, plain = false) => <button type="button" data-browser-act disabled={pending} onClick={onClick} className={plain ? browserPlain : browserPrimary}>{label}</button>;
  const composer = useSyncExternalStore(subscribeComposerReferenceTargets, () => composerReferenceTarget(threadId), () => undefined);
  const draft = useSyncExternalStore(subscribeDraftHeld, () => composer && readComposerDraft(composer.draftId), () => undefined);
  // The presses are the computer's; `after` is what the card says where there is no button.
  let act: ReactNode = null, after = "";
  if (live && !own) {
    const onComputer = (node: ReactNode) => { if (phone) after = t("browser.chat.card.onComputer"); else act = node; };
    if (kind === "offline" || kind === "closed") onComputer(button(t("browser.cause.host_offline.action"), press(browser.openChrome)));
    else if (kind === "allow" || kind === "debugging") onComputer(<ConnectChromeSteps botId={bot.id} button={browserPrimary} />);
    else if (kind === "choose") onComputer(button(t("browser.chat.act.choose"), openTab));
    else if (kind === "setup") onComputer(button(t("browser.chat.act.setup"), openTab));
    else if (kind === "stopped") { if (read.kind === "stopped") onComputer(button(t("browser.cause.stopped.action"), press(() => startChatAgain(bot.id, read.task)))); }
    else if (kind === "switching") onComputer(button(t("browser.chat.act.switch", { name }), press(() => switchBrowserNow(bot, dispatch)), true));
    else if (kind === "paused") {
      if (read.kind === "paused" && read.resume) onComputer(button(t("browserExt.resume.button"), press(() => resumeBrowserTask(bot.id, read.task))));
      else after = t("browser.chat.card.panel");
    } else if (kind === "ready") {
      const idle = (current: AppState) => {
        if (current.pendingQueued[threadId]?.some(entry => !entry.refused)) return false;
        if (goOn?.groupId) {
          const room = current.groups.find(group => group.id === goOn.groupId);
          return room?.threadId === threadId && !roomThreadWorking(room);
        }
        const profile = current.bots.find(item => item.id === bot.id);
        return profile?.threadId === threadId && !viewedTaskBot(profile).busy;
      };
      if (goOn?.now && idle(state) && composer?.botId === (goOn.groupId ? undefined : bot.id) && !bot.awaitingThreadSnapshot && !bot.staged
        && draft && !draft.held && !draft.text && !draft.att.length && !draft.reply && draft.mode === "chat") {
        const text = t("browserExt.yourTurn.continue");
        if (phone && !sent) after = t("browser.chat.card.tapContinue");
        act = <button type="button" data-browser-act disabled={sent} className={browserPrimary} onClick={event => {
          if (!idle(snapshot())) return;
          event.currentTarget.disabled = true;
          setSent(true);
          const send = { text, threadId, sendId: `browser-continue-${goOn.cardId}`, onError: () => setSent(false),
            onReceipt: ({ cancelled }: HelpSendReceipt) => { if (cancelled) setSent(false); } };
          if (goOn.groupId) {
            dispatch({ ...send, type: "sendGroup", groupId: goOn.groupId, mode: "chat", responderId: bot.id,
              keep: { draftId: `group:${goOn.groupId}:${threadId}`, text, responderId: bot.id } });
          } else {
            dispatch({ ...send, type: "send", botId: bot.id, keep: { draftId: `bot:${bot.id}:${threadId}`, text } });
          }
        }}>{text}</button>;
      }
    } else if (kind === "handoff") {
      // Its Continue stands in Chrome's side panel, so the press goes there; a Cloud home cannot open a Chrome.
      if (isCloudHome()) after = t("browserExt.yourTurn.chatReminder", { bot: name }); else onComputer(button(t("browser.cause.handoff.action"), press(browser.openChrome), true));
    } else act = button(t(today.actionKey, { name }), openTab, true);
  }
  const ready = live && kind === "ready", history = !live || own;
  return <div className="flex flex-col gap-1.5" data-browser-card={history ? "history" : kind}>
    <div className="flex items-center gap-2 text-[13px] text-ink"><BotAvatar bot={bot} size={22} />{name}</div>
    <div role="status" data-testid="browser-unavailable-row" className={`flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-3.5 py-3 text-[13px] leading-5 ${ready ? "border-transparent bg-success-soft text-ink" : history ? "border-hairline/50 text-ink-secondary" : "border-hairline/50 bg-card text-ink"}`}>
      {ready && <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />}
      <span className="min-w-0 flex-[1_1_200px] [overflow-wrap:anywhere]">{[sentence(), after].filter(Boolean).join(" ")}</span>
      {act}
      {note && <p role="status" className="w-full text-ink-secondary">{note}</p>}
      {error && <p role="alert" className="w-full text-danger">{error}</p>}
    </div>
  </div>;
}
