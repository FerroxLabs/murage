import { serviceOwnerNoLimits } from "./narrow-denials.ts";
import { extensionProfileForChoice } from './browser-mode-policy.ts';
import { homedir } from "node:os";
import { dataRoots } from "./data-roots.ts";
import { connectOwnerBrowser, removeOwnerBrowser } from "../electron/browser-extension-registration.mjs";
import { runningAppImage } from "../electron/desktop-relaunch.mjs";
// SPDX-License-Identifier: AGPL-3.0-or-later
// App-owned lifecycle. This module never registers a native host in a user's browser.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { startBrowserExtensionBroker } from "./browser-extension-broker.ts";
import { browserExtensionResourcesPath } from "./browser-extension-listing.ts";
import { extensionRefusal } from "./browser-extension-refusals.ts";
import { createBrowserExtensionService, type HandoffBy, type YourTurnInfo } from "./browser-extension-service.ts";
import { BrowserExtensionApprovals, browserActionCardTitle, type ContinuationInfo } from "./browser-extension-approvals.ts";
import { PayCardFlow } from "./pay-card.ts";
import { HUMAN_DECISION_MS } from "../shared/browser-extension-protocol.ts";
import type { ApprovalBus } from "./peer-approval.ts";
import type { PanelAvatars } from "./browser-extension-panel-avatar.ts";
import type { BotRecord } from "./store.ts";
import type { ProviderInstance } from "./contracts.ts";
import type { BindingContext } from "./browser-extension-policy.ts";
import { browserActivityStore } from "./browser-extension-activity.ts";
import { botColorHex } from "../shared/ember-colors.ts";
import { resolveCheckerConnection } from "./browser-action-checker-connection.ts";
import { fluxKey } from "./flux-config.ts";
import { BROWSER_EXTENSION_PAUSED_REASON } from "../shared/browser-unavailable.ts";
import { browserCopy } from "../shared/browser-copy.ts";

const HUMAN_WAIT_MS = HUMAN_DECISION_MS;
/** The name the extension shows for a bot: the bot's own name. The side panel adds the conversation's title itself. */
export function extensionBindName(bot: { name: string } | undefined, botId: string): string { return bot?.name ?? botId; }
/** One activity line for the side panel, in the same words the app's settings use for the access levels. */
export function extensionActivityText(line: { action: string; target?: string; site: string; decision: string }): string {
  return `${line.action}${line.target ? ` ${line.target}` : ""} on ${line.site}: ${line.decision === "Full permissive" ? "Full access" : line.decision}`;
}
type Broker = Awaited<ReturnType<typeof startBrowserExtensionBroker>>;
type Service = Awaited<ReturnType<typeof createBrowserExtensionService>>;
/** The folder the service keeps its state in. On Windows the native helper creates it (and sets its private ACL)
 * and refuses a folder that already exists, so only the other platforms create it here. */
export function prepareStateDirectory(directory: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") mkdirSync(directory, { recursive: true, mode: 0o700 });
}
/** The notices the browser's side panel sends for the app to carry out. Others (owner_revoked, share_requested ...) go to the service. */
const PANEL_REQUESTS = new Set(["owner_end_task", "owner_new_task", "owner_set_mode", "owner_turn_off"]);
/** CHROME-RESUME-FROM-APP: the owner-facing answer for each code the app's Resume can end with. Any code not listed is `resume_failed`, never a 500. */
const RESUME_ERROR_KEY: Record<string, string> = {
  stale_generation: "browserExt.owner.errorResumeChanged", not_paused: "browserExt.owner.errorResumeChanged", binding_inactive: "browserExt.owner.errorResumeChanged",
  binding_stopped: "browserExt.owner.errorStopped", handoff_use_continue: "browserExt.owner.errorUseContinue",
  update_extension: "browserExt.updateToResumeApp", owner_action_required: "browserExt.updateToResumeApp",
  host_offline: "browserExt.owner.errorResumeOffline", host_lost_uncertain: "browserExt.owner.errorResumeOffline", reconnect_required: "browserExt.owner.errorResumeOffline",
  deadline_exceeded_uncertain: "browserExt.owner.errorResumeSlow", site_denied: "browserExt.owner.errorResumeSite", incognito_denied: "browserExt.owner.errorResumeIncognito",
  resume_in_flight: "browserExt.owner.errorResumeBusy", resume_failed: "browserExt.owner.errorResumeFailed",
};
const RESUME_REFUSAL_TEXT: Record<string, string> = {
  stale_generation: "This task changed. Check it, then press Resume again.", not_paused: "This task changed. Check it, then press Resume again.", binding_inactive: "This task changed. Check it, then press Resume again.",
  binding_stopped: "This task was stopped.", handoff_use_continue: "Press Continue once you have done the step.",
  update_extension: "Update Murage for Chrome to resume from the app.", owner_action_required: "Update Murage for Chrome to resume from the app.",
  host_offline: "Chrome is not connected. Open Chrome, then try again.", host_lost_uncertain: "Chrome is not connected. Open Chrome, then try again.", reconnect_required: "Chrome is not connected. Open Chrome, then try again.",
  deadline_exceeded_uncertain: "Chrome has not answered yet. Check the Browser tab in a moment.",
  site_denied: "A shared tab is on a site this bot may not use. Go back to an allowed page or allow the site, then resume.", incognito_denied: "A shared tab is private (incognito). Close it, then resume.",
  resume_in_flight: "Resuming is already under way.", resume_failed: "Murage for Chrome could not resume this task. It stays paused. Try again or use the side panel.",
};

export class BrowserExtensionIntegration {
  readonly approvals: BrowserExtensionApprovals;
  private broker?: Broker;
  private service?: Service;
  private starting?: Promise<Service>;
  private expiry?: ReturnType<typeof setInterval>;
  private registrationProblem = "";
  private registrationCode = "";
  private options: { lifecycle?: <T>(botId:string,fn:()=>Promise<T>)=>Promise<T>; panelAvatars?: PanelAvatars; dataDir: string; socketDir: string; workspaceId: string; approvalBus: ApprovalBus; bot: (id: string) => BotRecord | undefined; protectedOrigins: string[]; createEngine?: Parameters<typeof createBrowserExtensionService>[0]["createEngine"]; collectFacts?: Parameters<typeof createBrowserExtensionService>[0]["collectFacts"]; /** `ownerOf`: the task's bot, when the owner pressed Stop in the browser itself. */ stopped?: (threadId: string, ownerOf?: string) => void;
    /** A Stop or a Resume of one of this bot's paused tasks was taken in (a browser choice may have waited for it). */
    stopSettled?: (botId: string) => void;
    /** The owner's latest proven instruction in a conversation (level-1 free navigation, coordinator ruling 0.1.62). */
    ownerInstruction?: (threadId: string) => { id: string; text: string } | undefined;
    /** A6: the owner's own message that started the turn running now in this conversation (explicit owner origin only), or undefined. */
    ownerTurnInstruction?: (threadId: string) => { id: string; text: string } | undefined;
    /** PAYFULL E1/E3/E4/E6-mark (owner q1024-paybuild): the running turn's generation, owner-typed, audience and email mark. */
    payTurn?: (threadId: string) => { generation: string; ownerTyped: boolean; ownerAudience: boolean; notOwnerAudience: boolean; emailMark: boolean } | undefined;
    /** PAYFULL A6: the owner's outcome row after a pay/terms card (one per request). */
    /** F2c: `rowId` is derived from the request id, so a row written again after a crash (before rowWritten was saved) is the same row. */
    payRow?: (threadId: string, botId: string, text: string, rowId: string) => void;
    /** PAYFULL r7 (owner q1024-paybuild, DECISIONS #42): the pay card is OFF on the live path until the event-time press guard and navigation
     *  hold exist (OPUS 15482d2311 / ASTRA adf932ab28 High). index.ts never sets this, so a pay step hands off as on dev/1024; startup still
     *  closes or settles any record an earlier build left. Only a build that ships the guard may turn it on. */
    payCardLive?: boolean;
    readTurn?: (botId: string, threadId: string) => ReturnType<NonNullable<Parameters<typeof createBrowserExtensionService>[0]['readTurn']>>;
    /** The hard floor asked for the owner: post the Your turn note in the conversation and send the push (no page text). */
    yourTurn?: (info: YourTurnInfo & { bot: BotRecord }) => void;
    /** B07 (1.0.26): a browser profile said hello (Chrome came back), with the bots holding a task on that profile. A switch away from
     * the extension that waited for Chrome to acknowledge its stop is retried now, so "still closing" clears on its own. */
    profileBack?: (botIds: string[]) => void;
    /** C2 / RES-002: the extension reported that the last step may have run. One plain line to the owner in the conversation. */
    outcomeUnknown?: (info: { context: BindingContext; text: string; bot: BotRecord }) => void;
    /** C2: the owner tightened the approval mode from the browser's side panel (never looser). */
    setMode?: (botId: string, mode: "step" | "task") => void;
    /** C2: the hand-over pause failed twice. The owner gets one plain line (press Stop) in the conversation. */
    handoffFailed?: (info: { context: BindingContext; site: string; text: string; bot: BotRecord }) => void;
    /** C2: the saved browser state could not be used and was set aside (or is newer than this Murage). Told once, to the owner. */
    stateRecovered?: (info: { kind: "damaged" | "newer"; text: string }) => void;
    /** C2 / T25: the owner pressed Continue after a hand-over. Start the bot's continuation turn. Return false when the bot is busy; it is tried again. */
    handoffContinue?: (info: { context: BindingContext; site: string; text: string; by?: HandoffBy; bot: BotRecord }) => boolean | void | Promise<boolean | void>;
    /** Whose turn is handing the tab over now (its Continue goes on as that one's). */
    handoffBy?: (context: BindingContext) => HandoffBy;
    /** The provider instances the bot-engine checker may use (text-only, never the bot's agent session). */
    botFolderOf?: (botId: string, threadId: string) => string | undefined;
    checkerInstances?: () => ProviderInstance[];
    /** T22: the owner answered a card after its call had returned WAITING (or after a restart). Start the continuation turn: the approved step
     * is repeated by the bot and used once, or the owner's decline is told to it. Return false when the bot is busy; it is tried again. */
    continueCard?: (info: ContinuationInfo & { bot: BotRecord }) => boolean | void | Promise<boolean | void>;
    /** A site card was put to the owner in this conversation, or came back with any answer but Allow. The owner's Share raises one outside a browser call. */
    siteAsked?: (threadId: string) => void;
    /** T20: a task ended (End task, Stop, idle, 8 hours, routine end, takeover). T34's end-of-task offer reads the status; this is the push. */
    taskEnded?: (info: { context: BindingContext; bot: BotRecord; taskId: string; reason: string }) => void;
    /** T20/T37: this conversation is an unattended routine run. A routine never asks, so it never mints a grant. */
    routine?: (threadId: string) => boolean;
    /** The provider turn running in a conversation now, from the server's turn state: the approval card (its summary quotes the model) names it. */
    turnOf?: (threadId: string) => string | undefined;
    /** The owner's saved rule for a site on this bot and browser profile (the approved-sites list). */
    siteSetting?: (botId: string, profileId: string, origin: string) => { rule: "allow" | "ask" | "never"; lowered?: boolean } | undefined;
    /** EXT-RESTART 4.1: the origins this bot's Settings list holds as Never on this profile. */
    savedNever?: (botId: string, profileId: string) => string[] };
  constructor(options: BrowserExtensionIntegration["options"]) {
    this.options = options;
    // Continuation records sit inside browser-extension/, which a backup never takes. A restart within 24 hours keeps a card answerable.
    this.approvals = new BrowserExtensionApprovals(options.approvalBus, {
      file: join(this.options.dataDir, "browser-extension", "approvals.json"),
      ...(options.turnOf ? { turnOf: options.turnOf } : {}),
      // Before anything runs from a late answer the binding is looked at again: the same generation, and the task still going.
      valid: record => { const binding = this.service?.status().bindings.find(item => item.bindingId === record.bindingId); return !!binding && binding.generation === record.generation && binding.state !== "stopped" && binding.taskEnded !== true; },
      onContinue: info => { const bot = this.options.bot(info.botId); return bot ? this.options.continueCard?.({ ...info, bot }) : true; },
    });
    this.approvals.dismissStale();
    // H87: a restart ends every restored task (SEC-07, Chrome's side ends it when it starts), so no saved approval can be honoured: their cards close now.
    this.approvals.endInvalid();
    // PAYFULL A6/A7: pay and terms records in their own file; before anything runs, open or approved cards close and spent ones are uncertain.
    this.payFlow = new PayCardFlow({ file: join(this.options.dataDir, "browser-extension", "pay-cards.json"), row: (record, text) => this.options.payRow?.(record.thread, record.bot, text, `pay-row-${record.id}`) });
    this.payFlow.startup();
  }
  private readonly payFlow: PayCardFlow;
  /** The Allow always sites a failed save turned back into Ask for this bot. Returned once; nothing when the service has not started. */
  avatarChanged(botId: string): void { this.service?.avatarChanged(botId); }
  async takeLoweredSites(botId: string): Promise<string[]> { try { return (await this.service?.takeLowered(botId)) ?? []; } catch { return []; } }
  /** The owner changed this bot's approval mode, its action check or (with `change`) a saved site rule. Pending cards for the bot's bindings die
   * and the service fences everything the old setting granted, before this returns its promise. Never throws. */
  settingsChanged(botId: string, change?: { origin: string; rule: "allow" | "ask" | "never" }): Promise<void> {
    const service = this.service;
    if (!service) return this.starting ? this.starting.then(() => this.settingsChanged(botId, change), () => {}) : Promise.resolve();
    try { for (const binding of service.status().bindings) if (binding.botId === botId) this.approvals.cancelBinding(binding.bindingId); } catch { /* the service fence below still runs */ }
    return service.settingsChanged(botId, change).catch(() => {});
  }
  /** EXT-RESTART 4.2: the owner saved Allow always in Settings (desktop only). Only this bot's running tasks on that profile get the site for
   * their task; their pending cards die first. Paused, idle, offline and routine bindings get nothing. Never throws. */
  settingsAllowed(botId: string, change: { origin: string; profileId: string }): Promise<void> {
    const service = this.service;
    if (!service) return this.starting ? this.starting.then(() => this.settingsAllowed(botId, change), () => {}) : Promise.resolve();
    try { for (const binding of service.status().bindings) if (binding.botId === botId && binding.profileId === change.profileId && binding.state === "active" && binding.taskEnded !== true && !this.isRoutineThread(binding.threadId)) this.approvals.cancelBinding(binding.bindingId); } catch { /* the service raise below still runs */ }
    try { return service.settingsAllowed(botId, change).catch(() => {}); } catch { return Promise.resolve(); }
  }
  /** True when this conversation is an unattended or routine run. Any throw reads as a routine: it only ever means "ask a human". */
  isRoutineThread(threadId: string): boolean { try { return this.options.routine?.(threadId) === true; } catch { return true; } }
  /** The owner answers a card. A card whose call already returned WAITING (or that survived a restart) needs the saved state loaded
   * first, so its binding can be looked at again before anything runs. */
  /** APPROVE-ALL (design 6.2 step 11): read only, whether this request is one of the extension's cards. Settles nothing. */
  pendingApprovals() { return this.approvals.pendingApprovals(); }
  approvalQueue() { return this.approvals.approvalQueue(); }
  knowsCard(requestId: string): boolean { return this.approvals.knows(requestId); }
  async answerCard(threadId: string, requestId: string, behavior: string | undefined): Promise<boolean> {
    if (!this.approvals.knows(requestId)) return false;
    if (!this.service) { try { await this.start(); } catch { /* the binding cannot be checked: the answer closes the card and runs nothing */ } }
    return this.approvals.resolve(threadId, requestId, behavior);
  }
  start(): Promise<Service> {
    if (this.service) return Promise.resolve(this.service);
    if (this.starting) return this.starting;
    this.starting = this.open().finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async open(): Promise<Service> {
    const directory = join(this.options.dataDir, "browser-extension");
    prepareStateDirectory(directory);
    const broker = await startBrowserExtensionBroker({ stateDir: this.options.socketDir, configAlias: "native-host.json", onMessage: (profileId, message) => this.handleBrokerMessage(profileId, message),
      // SABLE-B 5.7: a reconnected profile gets the server's per-binding hello steps (the fail-closed re-send). Nobody waits on them.
      onHello: profileId => { this.liveHello(profileId); } });
    try {
      const service = await createBrowserExtensionService({ broker, workspaceId: this.options.workspaceId, stateFile: join(directory, "state.json"), createEngine: this.options.createEngine, collectFacts: this.options.collectFacts, protectedOrigins: this.options.protectedOrigins,
        // The side panel shows the bot's name and the conversation, never the ids.
        ownerInstruction: context => this.options.ownerInstruction?.(context.threadId),
        ownerTurnInstruction: context => this.options.ownerTurnInstruction?.(context.threadId),
        readTurn: context => this.options.readTurn?.(context.botId, context.threadId),
        authorityFor: context => this.options.approvalBus.authorityFor?.(context.threadId,context.botId),
        approvalMode: context => this.options.bot(context.botId)?.browserApproval ?? "task",
        botName: context => this.options.bot(context.botId)?.name ?? "Your bot",
        siteSetting: (context, origin) => this.options.siteSetting?.(context.botId, context.profileId, origin),
        savedNever: context => this.options.savedNever?.(context.botId, context.profileId) ?? [],
        // Only a saved checker choice enables model checking; otherwise use local approval.
        checker: context => {
          const bot = this.options.bot(context.botId); const check = bot?.browserActionCheck;
          if (!check) return undefined;
          const connection = resolveCheckerConnection({ switch: check, instances: this.options.checkerInstances?.() ?? [], ...(bot?.modelSelection?.instanceId ? { botInstanceId: bot.modelSelection.instanceId } : {}), ...(bot?.id ? { botId: bot.id, cwd: this.options.botFolderOf ? this.options.botFolderOf(bot.id, context.threadId) : bot.cwd } : {}) });
          const key = fluxKey();
          const keyMark = key ? createHash("sha256").update(key).digest("hex") : null;
          // Fence owner settings, not catalog/refusal changes that reroute the transport while a check is in flight.
          return connection ? { deps: { transport: connection.transport, models: connection.models }, key: JSON.stringify([check, bot?.modelSelection?.instanceId ?? null, connection.models, keyMark]) } : undefined;
        },
        routine: context => this.isRoutineThread(context.threadId),
        // What only the app knows, for the browser's side panel: the conversation, the bot's colour, whether Full access is on, and the last lines of activity.
        avatar: context => { const bot = this.options.bot(context.botId); return bot && this.options.panelAvatars ? this.options.panelAvatars.get(bot) : Promise.resolve({ kind: "none" }); },
        panel: context => {
          const bot = this.options.bot(context.botId); if (!bot) return undefined;
          const title = bot.tasks?.find(task => task.threadId === context.threadId)?.title?.trim();
          const lines = browserActivityStore()?.list({ botId: context.botId, bindingId: context.bindingId }).slice(-20) ?? [];
          return { ...(title ? { conversation: title } : {}), ...(botColorHex(bot.color) ? { botColor: botColorHex(bot.color)! } : {}), full: bot.browserApproval === "full", ...(this.approvals.hasWaiting(context.bindingId) ? { phase: "waiting" as const } : {}),
            activity: lines.map(line => ({ time: new Date(line.at).toISOString().slice(11, 16), text: extensionActivityText(line) })) };
        },
        cardWaitingSince: context => this.approvals.waitingSince(context.bindingId),
        onTaskEnded: info => { this.approvals.cancelBinding(info.context.bindingId); const bot = this.options.bot(info.context.botId); if (bot) this.options.taskEnded?.({ ...info, bot }); },
        onHandoff: info => { const bot = this.options.bot(info.context.botId); if (bot) this.options.yourTurn?.({ ...info, bot }); },
        onHandoffFailed: info => { const bot = this.options.bot(info.context.botId); if (bot) this.options.handoffFailed?.({ ...info, bot }); },
        onStateRecovered: info => { this.options.stateRecovered?.(info); },
        // EXT-RESTART 3.7: one chat line per binding that was running a task when Chrome or Murage closed.
        onConnectionLost: info => { const bot = this.options.bot(info.context.botId); this.ownerLine(info.context, `Chrome or Murage closed while ${bot?.name ?? "your bot"} was using the browser, so the task is paused. Check the page, then press Resume in Murage or in the Murage for Chrome side panel.`); },
        onContinue: info => { this.continueWhenFree(info, 0); },
        ...(this.options.handoffBy ? { handoffBy: this.options.handoffBy } : {}),
        // The side panel already shows the conversation under the name, so the name is the bot's alone.
        botLabel: context => extensionBindName(this.options.bot(context.botId), context.botId),
        askSite: async (context, origin, binding) => {
          const bot = this.options.bot(context.botId);
          if (!bot) return "never";
          this.options.siteAsked?.(context.threadId);
          const state = await this.approvals.ask({ bot, threadId: context.threadId, bindingId: context.bindingId, generation: context.generation,
            digest: createHash("sha256").update(JSON.stringify(["site", context, origin])).digest("hex"),
            summary: `Let ${bot.name} read and work on ${origin}? Site access is remembered for this browser task. It does not approve purchases, messages or other changes.`, scope: "site", call:{tool:"browser_site",input:{origin}}, waitMs: HUMAN_WAIT_MS, binding, kind: "site", title: `${bot.name} wants to use ${(() => { try { return new URL(origin).host || origin; } catch { return origin; } })()}` });
          if (state !== "allow") this.options.siteAsked?.(context.threadId);
          return state === "allow" ? "allow" : state === "waiting" ? "waiting" : "ask";
        },
        askAction: async (context, action, binding) => {
          const bot = this.options.bot(context.botId);
          if (!bot) return false;
          // Plain fill/type data does not become an executable command at admission. Keep
          // its exact digest/length in the queue; the live action and binding retain all bytes.
          // This avoids imposing the durable card queue's 1 MiB cap on a No limits fill.
          const text = action.arguments.text;
          const queuedAction = serviceOwnerNoLimits(this.options.approvalBus.authorityFor?.(context.threadId, context.botId))
            && ['agent_browser_fill', 'agent_browser_type'].includes(action.name) && typeof text === 'string'
            ? { ...action, arguments: { ...action.arguments, text: { sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) } }, summary: action.summary.slice(0, 12000) }
            : action;
          const state = await this.approvals.ask({ bot, threadId: context.threadId, bindingId: context.bindingId, generation: context.generation, digest: action.digest, call:{tool:action.name,input:queuedAction}, summary: action.summary.slice(0, 12000), ...(action.pushSummary ? { pushSummary: action.pushSummary } : {}), waitMs: HUMAN_WAIT_MS, binding, kind: "action", title: browserActionCardTitle(bot.name, action), ...(action.cardKind ? { cardKind: action.cardKind } : {}) });
          return state === "allow" ? true : state === "waiting" ? "waiting" : false;
        },
        ...(this.options.payCardLive === true ? { payFlow: this.payFlow } : {}),
        payTurn: context => this.options.payTurn?.(context.threadId),
        askPay: async (context, card) => {
          const bot = this.options.bot(context.botId);
          if (!bot) return "cancelled";
          return this.approvals.ask({ bot, threadId: context.threadId, bindingId: context.bindingId, generation: context.generation, digest: card.digest, summary: card.summary.slice(0, 12000), title: card.rows.title, call: { tool: "agent_browser_pay_card", input: { request: card.id } }, waitMs: 45000 });
        },
        consumeApproval: (context, query) => this.approvals.consume({ bindingId: context.bindingId, kind: query.kind, binding: query.binding }),
      });
      this.broker = broker; this.service = service;
      await this.afterOpen(service, broker);
      // A task idle for 30 minutes, or running for 8 hours, ends even if the bot never calls again.
      this.expiry = setInterval(() => { void service.expireTasks().catch(() => {}); this.approvals.sweep(); void this.approvals.drain().catch(() => {}); }, 60_000); this.expiry.unref?.();
      return service;
    } catch (error) { await broker.close(); throw error; }
  }
  /** Everything the broker passes up: events, and the one kind of response that arrives with no request waiting (the restarted extension's
   * "the last step may have run"). Public so the broker-to-service path is testable end to end. */
  private pendingReports: { profileId: string; message: Parameters<Service["handleMessage"]>[1] }[] = [];
  private overflowed = new Set<string>();
  /** Profiles whose hello the live hook handled between publishing the service and the end of afterOpen (Astra M2). */
  private helloSinceOpen: Set<string> | undefined;
  /** The broker's hello hook: the per-binding hello steps once the service exists (SABLE-B 5.7), noted while afterOpen runs. */
  private liveHello(profileId: string): void {
    if (!this.service) return;
    this.service.onHello(profileId); this.helloSinceOpen?.add(profileId);
    this.profileBack(profileId);
  }
  private profileBack(profileId: string): void {
    // Only bots with a task on the profile that came back: another profile's hello cannot finish their stop and would only count a failed try.
    const botIds = [...new Set((this.service?.status().bindings ?? []).filter(binding => binding.profileId === profileId).map(binding => binding.botId))];
    if (botIds.length) try { this.options.profileBack?.(botIds); } catch { /* the next hello, turn or Retry repeats it */ }
  }
  private static readonly UNCERTAIN_TEXT = "The browser restarted during the last step, so it may not have finished. Check the page, then resume.";
  private static readonly SWITCHED_TEXT = "You switched browsers, so this browser task was stopped. Its last step may not have finished. Check the page.";
  private ownerLine(context: { botId: string }, text: string) {
    const bot = this.options.bot(context.botId);
    if (bot) { try { this.options.outcomeUnknown?.({ context: { ...context } as never, bot, text }); } catch { /* telling the owner is best effort */ } }
  }
  /** RES-002: the owner line, then the service's pause and mark. */
  private async reportUncertain(profileId: string, message: Parameters<Service["handleMessage"]>[1]): Promise<void> {
    if (message.type !== "response") return;
    this.approvals.cancelBinding(message.bindingId);
    const entry = this.service?.status().bindings.find(binding => binding.bindingId === message.bindingId);
    if (entry && entry.profileId === profileId && entry.state !== "stopped") this.ownerLine(entry, BrowserExtensionIntegration.UNCERTAIN_TEXT);
    await this.service?.handleMessage(profileId, message).catch(() => {});
  }
  /** EXT-RESTART 3.6, right after the service is published: queued reports in order, overflowed profiles, restored lines, then the hello
   * steps for every profile that was already live (its hello came before the service existed). */
  private async afterOpen(service: Service, broker: { profiles(): { profileId: string }[] }): Promise<void> {
    // Set in the same tick the service is published (open() calls this right after), before the first await below.
    this.helloSinceOpen = new Set();
    for (const { profileId, message } of this.pendingReports.splice(0)) await this.reportUncertain(profileId, message);
    for (const profileId of [...this.overflowed]) {
      this.overflowed.delete(profileId);
      for (const context of await service.markUncertain(profileId).catch(() => [])) this.ownerLine(context, BrowserExtensionIntegration.UNCERTAIN_TEXT);
    }
    service.flushRestoreLines();
    // Astra M2: a profile whose hello arrived live during the replay above already had its hello steps; running them again could pause a
    // task the owner resumed in between. Only the hellos that came before the service existed are run here.
    const handled = this.helloSinceOpen; this.helloSinceOpen = undefined;
    for (const profile of broker.profiles()) { if (handled?.has(profile.profileId)) continue; try { service.onHello(profile.profileId); } catch { /* the next hello repeats it */ } this.profileBack(profile.profileId); }
  }
  handleBrokerMessage(profileId: string, message: Parameters<Service["handleMessage"]>[1]): void {
    // The extension is talking to the helper, so setup worked: a leftover registration problem is no longer true.
    this.registrationProblem = ""; this.registrationCode = "";
    if (message.type === "response") {
      // RES-002: an uncertain report is owner news. Cards for the old step die first; the service pauses the binding and keeps the outcome-unknown mark.
      if (message.error?.code === "uncertain") {
        // EXT-RESTART 3.6: a report that arrives before open() publishes the service is queued (at most 64), never dropped; beyond 64 its
        // profile is remembered and every binding of it is marked after start.
        if (!this.service) {
          if (this.pendingReports.length < 64) this.pendingReports.push({ profileId, message });
          else if (!this.overflowed.has(profileId)) { this.overflowed.add(profileId); try { console.warn("Murage for Chrome: too many restart reports before start; every task on that browser profile is marked as possibly unfinished."); } catch { /* logging is best effort */ } }
          return;
        }
        void this.reportUncertain(profileId, message);
      }
      return;
    }
    if (message.type !== "event") return;
    // The owner pressed a button in the browser's own side panel that the app carries out. The extension is authenticated by the broker; each request
    // can only narrow what the bot may do, or start a new task with no grants. Anything else is ignored.
    if (message.event === "notice" && PANEL_REQUESTS.has(String(message.data?.kind))) { void this.panelRequest(profileId, message); return; }
    // Owner interruption invalidates cards before the async state reconciliation.
    if (["stopped", "paused", "takeover", "unshared", "disconnected"].includes(message.event)) this.approvals.cancelBinding(message.bindingId);
    const entry = this.service?.status().bindings.find(binding => binding.bindingId === message.bindingId);
    // A stop the app sent has already ended the task here; any other is the owner's own, pressed in the browser.
    if (message.event === "stopped" && entry) this.options.stopped?.(entry.threadId, entry.state === "stopped" ? undefined : entry.botId);
    // A Stop or a Resume settles a paused step. A Continue does not: the bot's reply goes on in this browser, and its end is the moment.
    const settles = message.event === "stopped" || (message.event === "resumed" && !(entry && "pausedReason" in entry && entry.pausedReason === "handoff"));
    void this.service?.handleMessage(profileId, message).catch(() => this.failClosed(message.bindingId, message.event))
      .then(() => { if (settles && entry) this.options.stopSettled?.(entry.botId); }).catch(() => {});
  }
  private async panelRequest(profileId: string, message: Extract<Parameters<Service["handleMessage"]>[1], { type: "event" }>): Promise<void> {
    try {
      const entry = this.service?.status().bindings.find(binding => binding.bindingId === message.bindingId);
      if (!entry || entry.profileId !== profileId) return;
      const kind = String(message.data.kind);
      if (kind === "owner_end_task") await this.ownerAction(entry.bindingId, "end", { surface: "panel" });
      else if (kind === "owner_new_task") await this.ownerAction(entry.bindingId, "start", { surface: "panel" });
      else if (kind === "owner_set_mode" || kind === "owner_turn_off") {
        const mode = kind === "owner_turn_off" ? "task" : message.data.mode;
        if (mode !== "step" && mode !== "task") return;
        const rank = { step: 0, task: 1, full: 2 } as const;
        const current = this.options.bot(entry.botId)?.browserApproval ?? "task";
        if (rank[mode] >= rank[current]) return; // only tighter
        this.options.setMode?.(entry.botId, mode);
        await this.settingsChanged(entry.botId);
      }
    } catch { /* the panel's next status shows what is true */ }
  }
  /** The continuation turn after Continue. A busy bot is tried again every few seconds, for half an hour or until the task is no longer running, and never run twice. */
  private continueWhenFree(info: { context: BindingContext; site: string; text: string; by?: HandoffBy }, attempt: number) {
    const bot = this.options.bot(info.context.botId); if (!bot) return;
    const status = this.service?.status().bindings.find(binding => binding.bindingId === info.context.bindingId);
    if (!status || status.state !== "active") return;
    let done: boolean | void | Promise<boolean | void> = true;
    try { done = this.options.handoffContinue?.({ ...info, bot }); } catch { return; }
    void Promise.resolve(done).then(result => {
      if (result === false && attempt < 360) { const timer = setTimeout(() => this.continueWhenFree(info, attempt + 1), 5_000); timer.unref?.(); }
    }, () => {});
  }
  /** A failed reconcile fails closed through one stop, never a stop for a task that is already stopped (that loops). */
  private failClosed(bindingId: string, event: string) {
    this.approvals.cancelBinding(bindingId);
    const state = this.service?.status().bindings.find(binding => binding.bindingId === bindingId)?.state;
    if (state === "stopped" || event === "stopped") return;
    void this.service?.stop(bindingId).catch(() => {});
  }
  private registrationOptions(browser: "chrome" | "edge" | "brave") {
    const configPath = this.broker?.configPath;
    if (!configPath) throw new Error("Start the browser helper before registering it.");
    // Mac and Linux: the launcher and its receipt live in the data folder, not
    // beside the broker socket in /tmp, which the system empties at restart.
    // Windows keeps its qualified per-user runtime folder.
    const registrationDirectory = process.platform === "win32" ? undefined : join(this.options.dataDir, "browser-extension", "native-host");
    if (registrationDirectory) mkdirSync(registrationDirectory, { recursive: true, mode: 0o700 });
    const appImage = runningAppImage() ?? undefined;
    return { ownerConfirmed: true, dataDir: this.options.dataDir, previousDataDirs: dataRoots().dataDir === this.options.dataDir ? dataRoots().previousRoots() : [], browser, configPath, registrationHome: homedir(), electronPath: process.execPath, registrationDirectory, appImage,
      resourcesPath: browserExtensionResourcesPath() };
  }
  /** Called only from explicit owner setup, not from a bot tool or connection heartbeat. */
  async connectOwner(browser: "chrome" | "edge" | "brave" = "chrome") {
    const service = await this.start();
    try { await connectOwnerBrowser(this.registrationOptions(browser)); this.registrationProblem = ""; this.registrationCode = ""; }
    catch (error) {
      this.registrationProblem = error instanceof Error ? error.message : "Browser helper registration could not finish.";
      this.registrationCode = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
      throw Object.assign(new Error(this.registrationProblem), { status: 409 });
    }
    return service;
  }
  async removeOwner(browser: "chrome" | "edge" | "brave" = "chrome") {
    // The broker's config path names the owned launcher; start it (it never
    // registers anything) so Remove works before any Connect this session.
    await this.start();
    if (this.service?.status().bindings.some(binding => binding.state === "active")) throw Object.assign(new Error("Stop browser tasks before removing the helper registration."), { status: 409 });
    try { return await removeOwnerBrowser(this.registrationOptions(browser)); }
    catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
      // Never delete what Murage cannot prove it wrote.
      throw Object.assign(new Error(code === "registration_ownership_conflict" ? "Another browser helper is registered under Murage's name, or its files were changed. Murage left them in place." : "Browser helper removal could not finish. Changed files were left in place."), { status: 409 });
    } finally { this.registrationProblem = ""; this.registrationCode = ""; }
  }
  /** A browser that is connected shows the helper works, so an earlier "needs repair" is stale: drop it. */
  private clearProblemWhenConnected() {
    if ((this.registrationProblem || this.registrationCode) && (this.service?.status().profiles.length ?? 0) > 0) { this.registrationProblem = ""; this.registrationCode = ""; }
  }
  setupProblem() { this.clearProblemWhenConnected(); return this.registrationProblem; }
  /** repair: this build needs the old owned registration removed first; foreign: another registration holds the name. */
  setupProblemKind(): "repair" | "foreign" | undefined {
    this.clearProblemWhenConnected();
    return this.registrationCode === "registration_repair_required" ? "repair" : this.registrationCode === "registration_ownership_conflict" ? "foreign" : undefined;
  }
  status() { return this.service?.status() ?? { profiles: [], bindings: [] }; }
  /** Used by owner-controlled packaging/setup only, never by a model/client endpoint. */
  hostConfigPath() { return this.broker?.configPath ?? null; }
  async releaseBot(botId: string): Promise<void> {
    // 1.0.26 browserfix: leaving the extension route when nothing was ever paired for this bot has nothing to stop. Starting
    // the broker just to find that out could fail every time, and the owner saw "still closing" forever with no extension.
    if (!this.service && !this.starting && !this.savedBindingFor(botId)) return;
    const service = await this.start();
    for (const binding of service.status().bindings.filter(item => item.botId === botId)) {
      // A binding no longer held (its never-sent record was dropped while this or an earlier stop waited on its first save) has nothing left to stop.
      const held = () => service.status().bindings.some(item => item.bindingId === binding.bindingId);
      if (!held()) continue;
      await this.ownerAction(binding.bindingId, 'stop');
      if (!service.stoppedByExtension(binding.bindingId) && held()) throw new Error('Chrome has not acknowledged stopping the old task.');
    }
  }
  /** The owner chose this bot's browser: its paused steps in chats that are not `running` end as the owner's Stop ends them. A chat whose
   * last step may not have finished gets one line. Only an owner's press reaches here (browser-mode-transition.ts). */
  async endPaused(botId: string, running: (threadId: string) => boolean): Promise<void> {
    if (!this.service && !this.starting && !this.savedBindingFor(botId)) return;
    const service = await this.start().catch(() => undefined);
    for (const binding of service?.status().bindings ?? []) {
      // With Chrome away a task reads "offline"; one that waits for the owner still names its reason.
      if (binding.botId !== botId || !(binding.state === "paused" || (binding.state === "offline" && "pausedReason" in binding)) || running(binding.threadId)) continue;
      const unsure = ("pausedReason" in binding && binding.pausedReason === "uncertain") || "outcomeUnknown" in binding;
      await this.ownerAction(binding.bindingId, "stop");
      if (unsure) this.ownerLine(binding, BrowserExtensionIntegration.SWITCHED_TEXT);
    }
  }
  /** The owner authorized this bot's browser from this chat. If its newest task there is stopped, a new one starts (no sites, no tabs carried
   * over). If Chrome cannot start it now, the stopped ones are forgotten, so the next bind is a first start and names its own reason;
   * not when the owner pressed Stop meanwhile (`wanted`): then the chat stays stopped.
   * Only an applied owner's choice reaches here (browser-mode-transition.ts, which already holds this bot's lifecycle gate). */
  async startChat(botId: string, threadId: string, wanted: () => boolean = () => true): Promise<void> {
    const profileId = this.options.bot(botId)?.browserExtensionProfileId;
    if (!profileId) return;
    const service = await this.start();
    const mine = () => service.status().bindings.filter(item => item.botId === botId && item.threadId === threadId && item.profileId === profileId && item.clientId === "owner");
    const newest = mine().at(-1);
    if (newest?.state !== "stopped") return;
    this.approvals.cancelBinding(newest.bindingId);
    try { await service.startNewTask(newest.bindingId, wanted); }
    catch { if (wanted() && mine().at(-1)?.state === "stopped") for (const old of mine()) await this.off(old.bindingId); }
  }
  /** When the owner last stopped browser work in this conversation, until they press Start again there. Read from the saved file while the
   * service has not started since a restart. */
  ownerStoppedAt(threadId: string): number | undefined {
    if (this.service) return this.service.ownerStoppedAt(threadId);
    try { return (JSON.parse(readFileSync(join(this.options.dataDir, "browser-extension", "state.json"), "utf8")) as { ownerStops?: Record<string, number> }).ownerStops?.[threadId]; }
    catch { return undefined; /* nothing saved */ }
  }
  /** A saved task record of this bot (state.json, or its unconfirmed write). Unreadable counts as saved: fail closed. */
  private savedBindingFor(botId: string): boolean {
    const file = join(this.options.dataDir, "browser-extension", "state.json");
    if (existsSync(`${file}.unconfirmed`)) return true;
    if (!existsSync(file)) return false;
    try { const stored = JSON.parse(readFileSync(file, "utf8")) as { bindings?: { context?: { botId?: unknown } }[] }; return !Array.isArray(stored.bindings) || stored.bindings.some(record => record?.context?.botId === botId); }
    catch { return true; }
  }
  /** `climb`: the 1.0.25 ladder's climb (grant On, index.ts ladderBind) keeps its rule that the one Chrome profile online may serve.
   *  Every other bind, the selected mode's admission included, uses only the profile the owner authorized. */
  async bind(bot: BotRecord, threadId: string, authorize?: () => boolean, climb = false) {
    if (bot.browserRelease) throw Object.assign(new Error('The old browser connection is still closing.'), { code: 'release_pending' });
    const service = await this.start();
    const profiles = service.status().profiles;
    // Only the profile the owner authorized (LEDGER B06: Install, then Authorize connection). A lone profile online is never used
    // for a turn before that (ASTRA 41a74205ab H1). What reaches the bot is a plain sentence, never a code.
    const profileId = bot.browserExtensionProfileId || climb ? extensionProfileForChoice({profile:bot.browserExtensionProfileId,browser:bot.browserExtensionBrowser},profiles) : undefined;
    // The owner did choose; the choice waits. Say what it waits for, never that Chrome is not connected.
    if (!profileId && bot.pendingBrowserChoice) {
      const paused = service.status().bindings.some(binding => binding.botId === bot.id && binding.state === "paused");
      throw Object.assign(new Error(paused ? browserCopy("browser.server.browser-mode-transition.4", { value0: bot.name }) : browserCopy("browser.queued", { name: bot.name })), { code: paused ? "switch_paused" : "switch_running" });
    }
    if (!profileId) throw Object.assign(new Error(profiles.length ? "Choose the browser profile to connect." : "Connect Murage for Chrome to use your browser. Your request stays in this conversation."), { code: "browser_extension_setup_required" });
    let binding: Awaited<ReturnType<Service["ensureBinding"]>>;
    try { binding = await service.ensureBinding({ botId: bot.id, threadId, profileId }, authorize); }
    catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw Object.assign(new Error(code === "host_offline" ? "The owner's browser is not connected right now." : code === "incompatible_capabilities" ? "Update Murage for Chrome in the owner's browser to use it with this version of Murage. Ask the owner to update the extension, then try again."
        : code === "update_murage" ? "Update Murage on this computer to use this version of Murage for Chrome. Ask the owner to update the app, then try again."
        : code === "binding_capacity" ? extensionRefusal(error)!.error : "The owner's browser could not be reached for this conversation."), { code: typeof code === "string" && ["host_offline","incompatible_capabilities","update_murage","binding_capacity"].includes(code) ? code : "browser_extension_not_ready" });
    }
    // Tools are mounted only for a binding that can act now. A paused, stopped
    // or offline one would list every browser tool and refuse every call.
    const status = service.status().bindings.find(item => item.bindingId === binding.bindingId) as { state?: string; pausedReason?: string } | undefined;
    const state = status?.state;
    if (state !== "active") throw Object.assign(new Error(state === "stopped" ? "Browser control is stopped for this conversation. Do not use the browser here unless the owner starts it again."
      : state === "paused" && status?.pausedReason === "handoff" ? "YOUR TURN: this step needs the owner. Murage has asked them. Ask the owner to press Continue in Murage for Chrome so you can carry on. Do not try another way to do the step."
      : state === "paused" && status?.pausedReason === "uncertain" ? "Browser control is paused because the owner's browser restarted during the last step, so that step may not have finished. Ask the owner to check the page and resume it in Murage or in the Murage for Chrome side panel before you carry on."
      : state === "paused" && status?.pausedReason === "connection_lost" ? "Browser control is paused because Chrome or Murage closed while you were using it. Ask the owner to check the page and press Resume in Murage or in the Murage for Chrome side panel before you carry on."
      : state === "paused" ? BROWSER_EXTENSION_PAUSED_REASON
      : "The owner's browser is not connected right now."), { code: state === "stopped" ? "stopped" : state === "paused" ? status?.pausedReason ?? "paused" : "host_offline", bindingId: binding.bindingId });
    return binding;
  }
  /** F32 ladder (owner: q1025-browserladder): the owner's Off. The task is stopped and forgotten, so after On the next bind is a first start. */
  async off(bindingId: string) {
    const service = this.service;
    if (!service) throw new Error("Browser connection is unavailable.");
    this.approvals.cancelBinding(bindingId);
    await service.off(bindingId);
  }
  /** `authorize` is the client route's own gate (the owner's grant among it): ensureBinding re-reads it after its reads, so an Off stored meanwhile sends no bind. */
  async externalBind(identity: { botId: string; threadId: string; profileId: string; clientId: string }, authorize: () => boolean) {
    if (this.options.bot(identity.botId)?.browserRelease) throw Object.assign(new Error('The old browser connection is still closing.'), { code: 'release_pending' });
    const service = await this.start();
    return service.ensureBinding(identity, authorize);
  }
  async dispatch(bindingId: string, method: string, params: Record<string, unknown>, authorize: () => boolean, bootstrapOnly = false) {
    const service = this.service;
    if (!service || !authorize()) throw new Error("Browser connection is unavailable.");
    if (method === "tools/list") return service.tools(bindingId, authorize);
    if (method !== "tools/call") throw new Error("Unsupported browser method.");
    return service.dispatch(bindingId, params.name, params.arguments ?? {}, authorize, bootstrapOnly);
  }
  /** The owner's actions. `surface` is where the request came from: the phone and the side panel may only tighten (stop, pause,
   * end the task, revoke, set a site to Ask or Never); raising a site's access is the desktop app's alone. Unknown means tighten only. */
  async ownerAction(bindingId: string, action: string, input: { origin?: string; access?: "allow" | "ask" | "never"; surface?: "desktop" | "phone" | "panel"; generation?: number } = {}) {
    const service = this.service;
    if (!service) throw new Error("Browser connection is unavailable.");
    // The owner's own press names its surface; Murage's stops (a switch, Off, a revoked client) name none.
    if (action === "stop") { this.approvals.cancelBinding(bindingId); return service.stop(bindingId, input.surface !== undefined); }
    if (action === "pause") { this.approvals.cancelBinding(bindingId); return service.pause(bindingId); }
    // RES-003: a new task after Stop is the owner's to start. It gives no authority back (a new binding, no grants), so the desktop, the panel and the phone may all do it; a bot call never reaches here.
    if (action === "start" || action === "newtask") {
      const binding=service.status().bindings.find(b=>b.bindingId===bindingId);
      const start=async()=>{
        const bot=binding&&this.options.bot(binding.botId);
        if(bot?.browserRelease||bot?.browserMode==='builtin'||bot?.browserMode==='chrome-direct')throw Object.assign(new Error('This browser choice changed. Open the Browser tab.'),{status:409,code:'revision_changed'});
        this.approvals.cancelBinding(bindingId);return service.startNewTask(bindingId);
      };
      return binding&&this.options.lifecycle?this.options.lifecycle(binding.botId,start):start();
    }
    // T25 / D9: Continue after a hand-over is the owner at the desktop or in the browser's own panel. The phone cannot.
    if (action === "continue") {
      if (input.surface !== "desktop" && input.surface !== "panel") throw Object.assign(new Error("Continue needs the Murage app on your computer."), { status: 403, errorKey: "browserExt.owner.errorContinueDesktop" });
      try { return await service.continueHandoff(bindingId); }
      catch (error) {
        const code = (error as { code?: string }).code;
        throw Object.assign(new Error(code === "not_handoff" ? "This step is not waiting for you." : "Press Continue in the Murage for Chrome side panel."), { status: 409, code, errorKey: code === "not_handoff" ? "browserExt.owner.errorNotWaiting" : "browserExt.owner.errorContinuePanel" });
      }
    }
    // A plain Resume does not answer a hand-over: the owner says they finished the step with Continue.
    // CHROME-RESUME-FROM-APP (1.0.23): the owner at the desktop resumes a plainly paused task. Desktop only (D4); a Resume does not end cards.
    if (action === "resume") {
      if (input.surface !== "desktop") throw Object.assign(new Error("Resume needs the Murage app on your computer, or the Murage for Chrome side panel."), { status: 403, errorKey: "browserExt.owner.errorResumeDesktop" });
      const waiting = service.status().bindings.find(item => item.bindingId === bindingId) as { state?: string; pausedReason?: string } | undefined;
      if (waiting?.state === "paused" && waiting.pausedReason === "handoff") throw Object.assign(new Error("Press Continue once you have done the step."), { status: 409, code: "handoff_use_continue", errorKey: "browserExt.owner.errorUseContinue" });
      if (typeof input.generation !== "number") throw Object.assign(new Error(RESUME_REFUSAL_TEXT.stale_generation), { status: 409, code: "stale_generation", errorKey: RESUME_ERROR_KEY.stale_generation });
      try { return await service.resumeFromApp(bindingId, input.generation); }
      catch (error) {
        const code = String((error as { code?: string }).code ?? (error as Error)?.message ?? "");
        throw Object.assign(new Error(RESUME_REFUSAL_TEXT[code] ?? RESUME_REFUSAL_TEXT.resume_failed), { status: 409, code: code in RESUME_ERROR_KEY ? code : (error as { code?: string }).code ?? "resume_failed", errorKey: RESUME_ERROR_KEY[code] ?? "browserExt.owner.errorResumeFailed" });
      }
    }
    // Ending a task, revoking a site and lowering a site all cancel the cards waiting on the old access before anything else.
    if (action === "end") { this.approvals.cancelBinding(bindingId); return service.endTask(bindingId); }
    if (action === "revoke" && input.origin) { this.approvals.cancelBinding(bindingId); return service.revoke(bindingId, input.origin); }
    if (action === "site" && input.origin && input.access) {
      if (input.access === "allow" && input.surface !== "desktop") throw Object.assign(new Error("Allowing a site needs the Murage app on your computer."), { status: 403 });
      // Tighten only: a Never stays a Never until the desktop app lifts it.
      if (input.access === "ask" && input.surface !== "desktop" && this.status().bindings.find(item => item.bindingId === bindingId)?.sites?.[input.origin] === "never") throw Object.assign(new Error("Lifting a Never needs the Murage app on your computer."), { status: 403 });
      if (input.access !== "allow") this.approvals.cancelBinding(bindingId);
      return service.setSiteAccess(bindingId, input.origin, input.access);
    }
    throw new Error("Use the browser extension to resume or share a tab.");
  }
  cancelThread(threadId: string) { this.approvals.cancelThread(threadId); }
  /** H87: the turn on this thread ended; its saved cards and answered approvals stay. */
  endTurn(threadId: string) { this.approvals.endTurn(threadId); }
  async close() {
    if (this.starting) await this.starting.catch(() => {});
    // A restart pauses what was running so the owner can Resume it; a task the owner stopped stays stopped.
    for (const binding of this.service?.status().bindings ?? []) { this.approvals.cancelBinding(binding.bindingId); if (binding.state !== "stopped") await this.service?.pause(binding.bindingId).catch(() => {}); }
    if (this.expiry) { clearInterval(this.expiry); this.expiry = undefined; }
    await this.service?.close();
    await this.broker?.close(); this.broker = undefined; this.service = undefined;
  }
}

/** Re-review H1: a routine run is not marked unattended (a scheduled or manual run comes in with an automation source), so the routine flag
 * is the unattended mark OR a live routine run in the thread (schedule, manual, webhook, channel or the card-continuation turn of a run). */
export function routineThreadSignal(deps: { isUnattended: (threadId: string) => boolean; routines: () => { isActiveThread(threadId: string): boolean } | null | undefined }): (threadId: string) => boolean {
  return threadId => deps.isUnattended(threadId) || deps.routines()?.isActiveThread(threadId) === true;
}

/** Re-review 2 H1: a turn started on another bot's behalf (ask_bot, delegation, a queued bot-to-bot ask, an inherited auto-approve) is
 * unattended when its source thread is unattended OR is a live routine run; the child thread is then marked like any unattended turn. */
export function delegatedTurnUnattended(deps: Parameters<typeof routineThreadSignal>[0], sourceThreadId?: string | null): boolean {
  return Boolean(sourceThreadId) && routineThreadSignal(deps)(sourceThreadId as string);
}
