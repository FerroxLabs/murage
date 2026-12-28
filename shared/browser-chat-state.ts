// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What is connected to what, for ONE chat of a bot. The chat's card and the Browser tab both read this and nothing else, so they
// cannot disagree. Pure: everything it reads is what the app already has.
export type BrowserTaskFacts = { bindingId: string; threadId: string; profileId?: string; clientId?: string; state: string; pausedReason?: string; outcomeUnknown?: boolean; handoff?: boolean; generation?: number };
export type BrowserExtensionFacts = { profiles: readonly { profileId: string; browser?: string; capabilities?: string[] }[]; bindings?: readonly BrowserTaskFacts[]; canResumeHere?: boolean };
export type BrowserBotFacts = { /** The owner's "Can use your browser"; Off sends every turn to the bot's own browser (server/browser-ladder.ts admissionRung). */ chrome?: "on" | "off"; browserMode?: "builtin" | "chrome-direct" | "chrome-extension"; useMyChrome?: boolean; browserTransport?: string | null; browserExtensionProfileId?: string; pendingBrowserChoice?: { mode: string } | null; busy?: boolean; tasks?: readonly { busy?: boolean }[] };

/** An extension that takes the app's Resume says so in its hello. */
export const APP_RESUME_CAPABILITY = "app_resume_v1";
export type ChatBrowserState =
  /** The bot's own browser. */
  | { kind: "own" }
  /** Not read yet, or it could not be read. */
  | { kind: "unknown" }
  /** The owner's new choice waits: for a running reply, or (`paused`) for a paused step. */
  | { kind: "switching"; to: string; paused: boolean }
  /** My Chrome (direct). */
  | { kind: "closed" } | { kind: "allow"; /** Chrome shows its question now. */ asked: boolean } | { kind: "debugging" }
  /** The extension: the bot's Chrome does not answer; none was ever chosen; no Chrome with the extension was seen. */
  | { kind: "offline" } | { kind: "choose" } | { kind: "setup" }
  /** This chat's newest task. `resume`: Murage can resume it; `cut`: Chrome or Murage closed during its last step. */
  | { kind: "stopped"; task: BrowserTaskFacts }
  | { kind: "paused"; task: BrowserTaskFacts; resume: boolean; cut: boolean }
  | { kind: "handoff"; task: BrowserTaskFacts }
  | { kind: "ready"; direct: boolean; task?: BrowserTaskFacts };

export const browserModeOf = (bot: BrowserBotFacts): "builtin" | "chrome-direct" | "chrome-extension" =>
  bot.chrome === "off" ? "builtin" : bot.browserMode ?? (bot.useMyChrome ? bot.browserTransport === "extension" ? "chrome-extension" : "chrome-direct" : "builtin");
const isChrome = (profile: { browser?: string }) => ["chrome", "chromium"].includes((profile.browser ?? "").toLowerCase());
/** The owner's own tasks of this bot in the Chrome chosen for it, oldest first. */
const ownTasks = (bot: BrowserBotFacts, status: BrowserExtensionFacts) =>
  (status.bindings ?? []).filter(task => (task.clientId ?? "owner") === "owner" && (task.profileId === undefined || task.profileId === bot.browserExtensionProfileId));

/** `direct`: Chrome's observed state for My Chrome (direct), as the open-chrome route answers it. `opened`: Open Chrome was pressed and
 *  this bot's Chrome still did not answer, so the way on is choosing or installing, never Open Chrome again. `asked`: Murage has asked this
 *  Chrome and the answer is still out. */
export function chatBrowserState(bot: BrowserBotFacts, threadId: string, status: BrowserExtensionFacts | null | undefined, direct?: string | null, opened = false, asked = false): ChatBrowserState {
  const mode = browserModeOf(bot);
  if (bot.pendingBrowserChoice) {
    const running = bot.busy === true || bot.tasks?.some(task => task.busy) === true;
    return { kind: "switching", to: bot.pendingBrowserChoice.mode, paused: !running && (status?.bindings ?? []).some(task => task.state === "paused") };
  }
  if (mode === "builtin") return { kind: "own" };
  if (mode === "chrome-direct") {
    if (direct === "ready") return { kind: "ready", direct: true };
    if (direct === "allow_not_given") return { kind: "allow", asked };
    return { kind: direct === "chrome_closed" ? "closed" : direct === "debugging_off" ? "debugging" : "unknown" };
  }
  if (!status) return { kind: "unknown" };
  const chosen = bot.browserExtensionProfileId, seen = status.profiles.some(isChrome);
  const profile = status.profiles.find(item => item.profileId === chosen);
  if (!chosen) return { kind: seen ? "choose" : "setup" };
  if (!profile) return { kind: !opened ? "offline" : seen ? "choose" : "setup" };
  const task = ownTasks(bot, status).filter(item => item.threadId === threadId).at(-1);
  if (task?.state === "stopped") return { kind: "stopped", task };
  if (task?.state === "paused") {
    if (task.handoff || task.pausedReason === "handoff") return { kind: "handoff", task };
    return { kind: "paused", task, cut: task.outcomeUnknown === true || task.pausedReason === "uncertain" || task.pausedReason === "connection_lost",
      resume: typeof task.generation === "number" && profile.capabilities?.includes(APP_RESUME_CAPABILITY) === true };
  }
  return { kind: "ready", direct: false, ...(task ? { task } : {}) };
}

/** The bot's live tasks (ready or paused) in chats other than this one, one per chat. A stopped task of another chat is not listed: that
 *  chat offers Start again when the owner is there. */
export function otherLiveTasks(bot: BrowserBotFacts, threadId: string, status: BrowserExtensionFacts | null | undefined): BrowserTaskFacts[] {
  if (browserModeOf(bot) !== "chrome-extension" || !status) return [];
  const newest = new Map(ownTasks(bot, status).map(task => [task.threadId, task]));
  newest.delete(threadId);
  return [...newest.values()].filter(task => task.state === "active" || task.state === "paused");
}

/** The state a card's recorded cause names, for the moment before the live state is read and for a card that is history. */
export function recordedBrowserState(code: string | undefined): ChatBrowserState["kind"] | undefined {
  switch (code) {
    case "host_offline": case "browser_extension_not_ready": return "offline";
    case "chrome_closed": return "closed";
    case "allow_not_given": return "allow";
    case "debugging_off": return "debugging";
    case "browser_extension_setup_required": return "setup";
    case "stopped": return "stopped";
    case "paused": case "connection_lost": case "uncertain": return "paused";
    case "handoff": return "handoff";
    case "switch_running": case "switch_paused": return "switching";
    // Named by nothing the app reads: the card keeps its own sentence until this chat has a live task.
    case "binding_capacity": case "incompatible_capabilities": case "update_murage": case "chrome_status_unknown": return "unknown";
    default: return undefined;
  }
}
