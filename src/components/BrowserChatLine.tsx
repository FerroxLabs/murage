// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The Browser tab's first line (DESIGN browser-1028 1.2): what the open chat is connected to, by name, and the bot's live tasks in its other
// chats. The same state as the chat's card. A button is drawn only where it acts.
import { useState, type ReactNode } from "react";
import { api, useStore, viewedTaskBot, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import { isPhoneClient } from "@/lib/phone-client";
import { knownSurface } from "@/lib/surface";
import { permissionModeOf } from "@/lib/permission-mode";
import type { ChatBrowser } from "@/lib/use-chat-browser";
import { browserPlain, browserPrimary, browserPressError, resumeBrowserTask } from "./BrowserChatCard";
import { startChatAgain } from "./BrowsesWith";
import { ConnectChromeSteps } from "./ConnectChromeSteps";
import { APP_RESUME_CAPABILITY, browserModeOf, otherLiveTasks, type BrowserTaskFacts } from "../../shared/browser-chat-state";

/** The open chat's level replaces how the bot asks: at No limits the stored choice has no effect, so it is not drawn. */
export function BrowserNoLimitsLine({ bot }: { bot: Bot }) {
  return browserModeOf(bot) !== "builtin" && permissionModeOf(viewedTaskBot(bot)) === "unlimited" ? <p data-no-limits-line className="text-[13px] leading-5 text-ink">{t("browser.chat.tab.noLimits", { name: bot.name })}</p> : null;
}

export function BrowserChatLine({ bot, browser }: { bot: Bot; browser: ChatBrowser }) {
  const { state: store } = useStore();
  const [pending, setPending] = useState(false), [note, setNote] = useState(""), [error, setError] = useState("");
  const { state } = browser, name = bot.name, phone = isPhoneClient() || knownSurface() === "remote";
  const status = browser.status === "failed" ? null : browser.status;
  const chatName = (threadId: string) => bot.tasks?.find(task => task.threadId === threadId)?.title || store.groups?.find(group => group.threadId === threadId)?.name || undefined;
  const chat = chatName(bot.threadId) ?? t("browser.chat.tab.thisChat");
  const press = (work: () => Promise<string | void>) => () => {
    setPending(true); setNote(""); setError("");
    void work().then(said => setNote(said ?? ""), cause => setError(browserPressError(cause))).finally(() => { setPending(false); browser.refresh(); });
  };
  const button = (label: string, onClick: () => void, primary = false) => <button key={label} type="button" disabled={pending} onClick={onClick} className={primary ? browserPrimary : browserPlain}>{label}</button>;
  const act = (action: "stop" | "pause", task: BrowserTaskFacts) => press(async () => { await api(`/api/bots/${encodeURIComponent(bot.id)}/browser-extension`, { method: "POST", body: JSON.stringify({ action, bindingId: task.bindingId }) }); });
  const resumable = (task: BrowserTaskFacts) => !phone && !task.handoff && task.pausedReason !== "handoff" && typeof task.generation === "number"
    && status?.profiles.find(profile => profile.profileId === (task.profileId ?? bot.browserExtensionProfileId))?.capabilities?.includes(APP_RESUME_CAPABILITY) === true;
  const taskButtons = (task: BrowserTaskFacts) => <>
    {task.state === "active" && button(t("browser.chat.act.pause"), act("pause", task))}
    {task.state === "paused" && resumable(task) && button(t("browserExt.resume.button"), press(() => resumeBrowserTask(bot.id, task)))}
    {button(t("browser.chat.act.stop"), act("stop", task))}
  </>;
  const line = (dot: "ok" | "warn" | "off", bold: string, rest: (string | false | undefined)[], buttons?: ReactNode) => <div data-chat-line={state.kind} className="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-xl border border-hairline/50 bg-card px-3 py-2.5 text-[13px] leading-5 text-ink">
    <Dot tone={dot} />
    <span role="status" className="min-w-0 flex-[1_1_180px] [overflow-wrap:anywhere]">{bold && <span className="font-semibold">{bold}</span>}{bold && " "}{rest.filter(Boolean).join(" ")}</span>
    {buttons && <span className="flex flex-wrap gap-2">{buttons}</span>}
    {note && <p role="status" className="w-full text-ink-secondary">{note}</p>}
    {error && <p role="alert" className="w-full text-danger">{error}</p>}
  </div>;
  const uses = t("browser.chat.tab.uses", { name }), shared = t("browser.chat.tab.shared", { name });
  // Another Chrome with the extension is there: the row below has the orange Authorize for it.
  const other = state.kind === "offline" && !!status?.profiles.some(profile => ["chrome", "chromium"].includes((profile.browser ?? "").toLowerCase()));
  const openChrome = phone ? undefined : button(t("browser.cause.host_offline.action"), press(browser.openChrome), !other);
  const connect = phone ? undefined : <ConnectChromeSteps botId={bot.id} button={browserPrimary} />;
  let first: ReactNode = null;
  switch (state.kind) {
    case "own": first = line("off", "", [t("browser.chat.tab.own", { name }), shared]); break;
    case "closed": first = line("warn", t("browser.chat.tab.directClosed", { name }), [shared], openChrome); break;
    case "allow": first = state.asked ? line("warn", t("browser.chat.tab.directAllow", { name }), [t("browser.chat.tab.clickAllow"), shared], connect) : line("warn", t("browser.chat.tab.directNotIn", { name }), [t("browser.chat.act.pressConnect"), shared], connect); break;
    case "debugging": first = line("warn", t("browser.chat.tab.directNotIn", { name }), [t("browser.chat.act.pressConnectSwitch"), shared], connect); break;
    case "offline": first = line("warn", "", [t("browser.chat.tab.offline")], openChrome); break;
    case "stopped": first = line("off", uses, [t("browser.chat.tab.stopped", { chat })], phone ? undefined : button(t("browser.cause.stopped.action"), press(() => startChatAgain(bot.id, state.task)), true)); break;
    case "handoff": first = line("warn", uses, [t("browser.chat.tab.paused", { chat }), t("browser.cause.handoff.message"), t("browserExt.yourTurn.chatReminder", { bot: name })], taskButtons(state.task)); break;
    case "paused": first = line("warn", uses, [t("browser.chat.tab.paused", { chat }), state.cut && t("browser.chat.card.cut"), !resumable(state.task) && t("browser.chat.card.panel")], taskButtons(state.task)); break;
    case "ready": first = state.direct ? line("ok", t("browser.chat.tab.directReady", { name }), [shared]) : line("ok", uses, [t("browser.chat.tab.ready", { chat })], state.task && taskButtons(state.task)); break;
    // Choosing, installing and a choice that waits have their own row below; an unread state claims nothing.
    default: break;
  }
  const others = otherLiveTasks(bot, bot.threadId, status);
  return <div className="flex flex-col gap-3" data-browser-chats>
    {first}
    {others.length > 0 && <div data-other-chats><h3 className="text-[13px] font-semibold text-ink">{t("browser.chat.tab.others", { name })}</h3>
      {others.map(task => <div key={task.bindingId} data-other-chat className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-2 border-t border-hairline/30 py-2 text-[13px] text-ink"><Dot tone={task.state === "active" ? "ok" : "warn"} />
        <span className="min-w-0 flex-[1_1_140px] [overflow-wrap:anywhere]">{t(task.state === "active" ? "browser.chat.tab.ready" : "browser.chat.tab.paused", { chat: chatName(task.threadId) ?? name }).replace(/[.。।]$/u, "")}</span>
        <span className="flex flex-wrap gap-2">{taskButtons(task)}</span></div>)}</div>}
    {!first && error && <p role="alert" className="text-xs text-danger">{error}</p>}
    <BrowserNoLimitsLine bot={bot} />
  </div>;
}
const Dot = ({ tone }: { tone: "ok" | "warn" | "off" }) => <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${tone === "ok" ? "bg-success" : tone === "warn" ? "bg-warning" : "bg-ink-secondary"}`} />;
