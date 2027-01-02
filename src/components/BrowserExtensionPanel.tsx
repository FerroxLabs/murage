import { BrowserPreflight } from './BrowserPreflight';
// SPDX-License-Identifier: AGPL-3.0-or-later
import { rememberChromeOffer } from "@/lib/chrome-settings";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useBrowserApprovalMode, type ApprovalMode } from "./BrowserApprovalMode";
import { BrowserApprovedSites } from "./BrowserApprovedSites";
import { BrowserActivityLog } from "./BrowserActivityLog";
import { t } from "@/lib/browser-words";
import { permissionModeOf } from "@/lib/permission-mode";
import { APP_RESUME_CAPABILITY } from "../../shared/browser-chat-state";
import { isPhoneClient } from "@/lib/phone-client";
import { ChromeStoreButton } from "./ChromeStoreButton";
import { api, viewedTaskBot, type Bot } from "@/state/store";
export type ExtensionSiteAccess = "allow" | "ask" | "never";
export type BrowserExtensionPanelStatus = {
  profiles: { profileId: string; browser: string; extensionVersion?: string; capabilities?: string[] }[];
  bindings: { bindingId: string; botId: string; threadId: string; profileId: string; state: "active" | "paused" | "stopped"; /** CHROME-RESUME-FROM-APP: the generation the app shows (the Resume names it). */ generation?: number; /** The last step may have run (an uncertain restart report). */ outcomeUnknown?: boolean; /** EXT-RESTART 3.7: why the server paused it (connection_lost, uncertain, handoff). */ pausedReason?: string; /** Paused for a step only the owner can do (spec 2.5.1). */ handoff?: boolean; /** The task ended (End task or Stop): the offer to allow its sites for good reads this. */ taskEnded?: boolean; /** A failed save turned Allow always sites back to Ask (the status poll carries it). */ sitesLowered?: boolean; sites: Record<string, ExtensionSiteAccess> }[];
  helper: { running: boolean; reason?: string; problem?: "repair" | "foreign" | "failed"; shared?: Partial<Record<Browser, string[]>> };
  storeUrl: string | null;
  extensionBuild?: "release" | "development" | "none";
  /** The server's route for starting a new task after Stop (C2). Absent until that route exists; the button stays hidden. */
  startTaskRoute?: string;
  /** CHROME-RESUME-FROM-APP: the route says this request comes from the Murage app on this computer (the server check is the authority). */
  canResumeHere?: boolean;
};
type Browser = "chrome" | "edge" | "brave";
/** The tasks the server says have ended, whose sites the bot used (spec 2.3). */
export const endedBindingIds = (status: BrowserExtensionPanelStatus | null | undefined): string[] => (status?.bindings ?? []).filter(item => item.taskEnded === true).map(item => item.bindingId);
/** Whether any binding says a failed save lowered the owner's Allow always sites. */
export const sitesLoweredIn = (status: BrowserExtensionPanelStatus | null | undefined): boolean => (status?.bindings ?? []).some(item => item.sitesLowered === true);
/** The feature check for Start a new task: the server advertises its own route, and only an app route counts. */
export const startNewTaskRoute = (status: BrowserExtensionPanelStatus | null | undefined): string | null =>
  typeof status?.startTaskRoute === "string" && /^\/api\/[A-Za-z0-9/_-]+$/.test(status.startTaskRoute) ? status.startTaskRoute : null;
const BROWSER_NAMES: Record<string, string> = { chrome: "Chrome", edge: "Edge", brave: "Brave", chromium: "Chromium" };
/** "Chrome and Brave", in the order the owner chose first. */
export function browserList(chosen: Browser, shared: string[] | undefined): string {
  const names = [chosen, ...(shared ?? []).filter(item => item !== chosen)].map(item => BROWSER_NAMES[item] ?? item);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}
/** Murage for Chrome is connected in at least one Chrome profile. Its hello
 * says "chromium" in Chrome, Edge and Brave alike, so such a profile counts as
 * paired but is never chosen for the owner: the picker asks. The profile is
 * named only when it is the one Chrome profile and says "chrome". Same rule as
 * server/user-chrome.ts pairedExtensionProfile. */
/** EXT-RESTART FU-6: an extension older than 1.0.1 sends no resumedAt, so the app takes none of its Resumes in (fail closed). The
 * owner is told the next step instead of a silent refusal. An unknown or unparsable version is not flagged. */
export function extensionNeedsUpdate(version: string | undefined): boolean {
  const parts = (version ?? "").split(".").map(part => Number(part));
  if (!version || parts.some(part => !Number.isSafeInteger(part) || part < 0)) return false;
  const [major = 0, minor = 0, patch = 0] = parts;
  return major < 1 || (major === 1 && minor === 0 && patch < 1);
}
/** CHROME-RESUME-FROM-APP: the owner's Resume at the desktop needs an extension that says so in its hello. */
export { APP_RESUME_CAPABILITY };
export const canResumeFromApp = (status: BrowserExtensionPanelStatus | null | undefined, binding: BrowserExtensionPanelStatus["bindings"][number]): boolean =>
  status?.canResumeHere === true && binding.state === "paused" && !binding.handoff && binding.pausedReason !== "handoff" && typeof binding.generation === "number"
  && status.profiles.find(profile => profile.profileId === binding.profileId)?.capabilities?.includes(APP_RESUME_CAPABILITY) === true;
export function pairedExtensionProfile(profiles: ReadonlyArray<{ profileId: string; browser?: string }>): { ready: boolean; profileId?: string } {
  const chrome = profiles.filter(profile => ["chrome", "chromium"].includes((profile.browser ?? "").toLowerCase()));
  const named = chrome.length === 1 && (chrome[0]!.browser ?? "").toLowerCase() === "chrome" ? chrome[0]!.profileId : undefined;
  return { ready: chrome.length > 0, ...(named ? { profileId: named } : {}) };
}
/** Bots moved from remote debugging to Murage for Chrome by the panel itself,
 * so the extension panel can say so once. */
export const upgradedToExtension = new Set<string>();
/** The browser this bot was connected in before, else Chrome. */
export function rememberedBrowser(bot: Pick<Bot, "browserExtensionBrowser">): Browser { return bot.browserExtensionBrowser ?? "chrome"; }
const control = "browser-extension-control min-h-11 rounded-lg bg-control px-3 py-2 text-sm text-ink disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
export function BrowserExtensionConsent({ botName, pending, onConfirm, onCancel }: { botName: string; pending: boolean; onConfirm: () => void; onCancel: () => void }) {
  return <div role="dialog" data-box-exempt="inline confirm inside a section" aria-label="Use my browser" className="flex flex-col gap-3 rounded-lg bg-card p-3 text-sm text-ink">
    <p>{botName} can work in tabs you share through Murage for Chrome, using your signed-in accounts.</p>
    <p className="text-ink-secondary">You choose the sites it may access. Actions that send, post, buy or change something need separate approval. You can pause or stop in the browser.</p>
    <p className="text-ink-secondary">Setup is optional. Keep using Murage without the extension if you prefer.</p>
    <div className="flex flex-wrap gap-2"><button className={control} disabled={pending} onClick={onConfirm}>Set up my browser</button><button className={control} disabled={pending} onClick={onCancel}>Keep current browser</button></div>
  </div>;
}
/** The panel's own setup progress, kept in the page only. `added`: the owner said Murage for
 * Chrome is in their browser. `picker`: show the browser choice. `changing`: Change reopened step 3. */
export type SetupWizard = { added: boolean; picker: boolean; changing: boolean };
const NO_WIZARD: SetupWizard = { added: false, picker: false, changing: false };
export type SetupStep = 1 | 2 | 3 | "done";
/** Which setup step is open. Step 1 ticks when Murage for Chrome is seen (a profile said hello) or
 * the owner says it is added; step 2 when this bot's profile is connected; step 3 once the approval
 * mode the server stores for this bot is known (every bot has one, so a connected bot goes straight
 * to the summary), unless Change reopened it. The order is fixed: a later step never opens before an
 * earlier one ticks. */
export function setupProgress(status: BrowserExtensionPanelStatus | null, profileId: string | undefined, wizard: SetupWizard, modeKnown: boolean, chosenBrowser?: Browser): { step: SetupStep; done: [boolean, boolean, boolean] } {
  // Step 2 needs this bot's own profile: while the owner still has to pick one, setup is not finished.
  const two = !!profileId && !!status?.profiles.some(profile => profile.profileId === profileId);
  const one = two || !!status?.profiles.some(profile=>!chosenBrowser||profile.browser.toLowerCase()===chosenBrowser) || wizard.added;
  const three = two && modeKnown && !wizard.changing;
  return { step: !one ? 1 : !two ? 2 : !three ? 3 : "done", done: [one, two, three] };
}
const SUMMARY: Record<ApprovalMode, "browserExt.setup.summary.step" | "browserExt.setup.summary.task" | "browserExt.setup.summary.full"> = { step: "browserExt.setup.summary.step", task: "browserExt.setup.summary.task", full: "browserExt.setup.summary.full" };
const MODE_NAME: Record<ApprovalMode, "browserExt.mode.step.name" | "browserExt.mode.task.name" | "browserExt.mode.full.name"> = { step: "browserExt.mode.step.name", task: "browserExt.mode.task.name", full: "browserExt.mode.full.name" };
type ViewProps = { botId?: string; botName: string; profileId?: string; status: BrowserExtensionPanelStatus | null; pending: boolean; error: string; connectBrowser: Browser; onConnectBrowser: (browser: Browser) => void; onCheck: (browser: Browser) => void; onProfile: (profileId: string) => void; onAction: (action: "stop" | "pause", bindingId: string) => void; /** CHROME-RESUME-FROM-APP: Resume at the generation shown. */ onResume?: (bindingId: string, generation: number) => void; resumeNote?: string; /** Start a new task after Stop; shown only when the status carries the route. */ onStartNew?: (bindingId: string) => void; onSite: (bindingId: string, origin: string, access: ExtensionSiteAccess) => void; onOwnBrowser?: () => void;
  /** Mode, approved sites and activity (T34); the container fills it. */ settings?: ReactNode; /** Moved here from remote debugging by itself: say so once. */ upgraded?: boolean; onDismissUpgraded?: () => void; removing?: boolean; removedNote?: string; onRepair?: (browser: Browser) => void; onRemoveAsk?: () => void; onRemoveConfirm?: (browser: Browser) => void; onRemoveCancel?: () => void;
  /** Setup step 3: the three cards (compact) for the first choice, the full settings after Change. */ modeCards?: ReactNode; modeSettings?: ReactNode; approvalMode?: ApprovalMode; /** The server's stored mode has been read. */ modeKnown?: boolean; /** The read itself: step 3 shows no choice until it is in, and offers Try again when it failed. */ modeRead?: "loading" | "failed" | "known"; onModeRetry?: () => void;
  /** Full access was on during this visit: its settings stay reachable on step 1 or 2 after it is turned off. */ keepSettings?: boolean; /** The title of the chat a task belongs to. */ chatTitle?: (threadId: string) => string | undefined; /** The open chat: its newest task comes first, and other chats are listed only while theirs is live. */ threadId?: string; /** In the Browser tab the line on top says the state and holds the buttons; the open chat's level is said there too. */ inTab?: boolean; /** The open chat is at No limits: how the bot asks has no effect, so it is not drawn. */ noLimits?: boolean; /** r940: in the Browser tab everything but an error stands behind this one row. */ more?: { open: boolean; onToggle: () => void }; wizard?: SetupWizard; onWizard?: (patch: Partial<SetupWizard>) => void; noSetup?: boolean; settingsPage?: boolean };
export function BrowserExtensionPanelView({ threadId, inTab = false, noLimits = false, more, chatTitle, botId, botName, profileId, status, pending, error, connectBrowser, onConnectBrowser, onCheck, onProfile, onAction, onResume, resumeNote, onStartNew, onSite, onOwnBrowser, settings, upgraded, onDismissUpgraded, removing, removedNote, onRepair, onRemoveAsk, onRemoveConfirm, onRemoveCancel, modeCards, modeSettings, approvalMode = "task", modeKnown = false, modeRead = modeKnown ? "known" : "loading", onModeRetry, keepSettings = false, wizard = NO_WIZARD, onWizard, noSetup = false, settingsPage = false }: ViewProps) {
  const connected = !!status?.profiles.some(profile => profileId ? profile.profileId === profileId : profile.browser.toLowerCase() === connectBrowser);
  // The stored profile is gone (a reinstalled extension makes a new id) while others are live: offer the picker, and for a single new profile an owner-confirmed rebind.
  const replaced = !!profileId && !!status && status.profiles.length > 0 && !connected;
  const progress = setupProgress(status, profileId, wizard, modeKnown, connectBrowser);
  const finished = progress.step === "done";
  const showPicker = wizard.picker || connectBrowser !== "chrome";
  // One row per chat, its newest task: the open chat's whatever its state, another chat's only while it is live.
  const newest = new Map((status?.bindings ?? []).map(binding => [binding.threadId, binding]));
  const tasks = threadId === undefined ? status?.bindings ?? [] : [...newest.values()].filter(binding => binding.threadId === threadId || binding.state === "active" || binding.state === "paused").sort((a, b) => Number(b.threadId === threadId) - Number(a.threadId === threadId));
  const stepItem = (n: 1 | 2 | 3, title: string, doneLine: string, body: ReactNode) => {
    const state = progress.step === n ? "current" : progress.done[n - 1] ? "done" : "todo";
    return <li key={n} data-step={n} data-state={state} aria-current={state === "current" ? "step" : undefined} className={`flex flex-col gap-3 rounded-lg p-3 ${state === "current" ? "bg-card" : ""}`}>
      <div className="flex items-start gap-3"><span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${state === "done" ? "bg-accent text-app" : state === "current" ? "border border-accent text-ink" : "border border-hairline text-ink-secondary"}`}>{state === "done" ? "\u2713" : n}</span>
        <div className="flex min-w-0 flex-col"><span className={`font-medium ${state === "todo" ? "text-ink-secondary" : ""}`}>{title}</span>{state === "done" && <span className="text-ink-secondary">{doneLine}</span>}</div></div>
      {state === "current" && body}
    </li>;
  };
  const failed = error && <p role="alert" className="rounded-lg border border-danger/30 p-3 text-danger">{error}</p>;
  const settingsRows = <>
    {/* The Browser tab says a Chrome that does not answer, and No limits, on its first line. */}
    {!(inTab && status && (!connected || (finished && noLimits))) && <p role="status" aria-live="polite" className="text-ink-secondary">{!status ? (error ? "Browser connection unavailable" : "Checking browser connection…") : finished ? t(noLimits ? "browser.chat.tab.noLimits" : SUMMARY[approvalMode], { bot: botName, name: botName }) : connected ? "Connected through Murage for Chrome" : profileId && status.profiles.length ? "Your selected browser profile is not connected" : "Set up Murage for Chrome"}</p>}
    {!settingsPage && finished && !noLimits && onWizard && <button className={control} data-action="change-setup" onClick={() => onWizard({ changing: true })}>{t("browserExt.setup.change")}</button>}
    {!more && failed}
    {/* noSetup hides install and connect (steps 1-2) only; step 3, how the bot asks, stays reachable through Change. */}
    {!settingsPage && (!noSetup || (progress.step === 3 && !noLimits)) && !finished && (status || error) && <ol aria-label={t("browserExt.setup.label")} data-setup-steps className="flex flex-col gap-2">
      {!noSetup && stepItem(1, t("browserExt.setup.step1.title"), t("browserExt.setup.step1.done"), <>
        {status?.extensionBuild === "development" ? <p>Open Murage for Chrome in your browser to connect. This build uses an unpacked development extension.</p> : <p className="text-ink-secondary">{t("browserExt.setup.step1.body")}</p>}
        {status?.storeUrl && <ChromeStoreButton botId={botId} browser={connectBrowser} storeUrl={status.storeUrl} className={`${control} text-center`} label={t("browserExt.setup.step1.store")} />}
        {onWizard && <button className={control} data-action="setup-added" onClick={() => onWizard({ added: true })}>{t("browserExt.setup.step1.added")}</button>}
      </>)}
      {!noSetup && stepItem(2, t("browserExt.setup.step2.title"), t("browserExt.setup.step2.done"), <>
        <p className="text-ink-secondary">{status?.helper.reason || (status?.helper.running ? t("browserExt.setup.step2.waiting", { bot: botName }) : t("browserExt.setup.step2.body", { bot: botName }))}</p>
        {status?.helper.problem === "repair" && onRepair && <button className={control} disabled={pending} onClick={() => onRepair(connectBrowser)}>Repair connection</button>}
        {showPicker ? <label className="flex flex-col gap-2">Browser to connect<select className={control} value={connectBrowser} disabled={pending} onChange={event => onConnectBrowser(event.target.value as "chrome" | "edge" | "brave")}><option value="chrome">Chrome</option><option value="edge">Edge</option><option value="brave">Brave</option></select></label>
          : onWizard && <button className="self-start text-ink-secondary underline focus-visible:ring-2 focus-visible:ring-accent" data-action="other-browser" onClick={() => onWizard({ picker: true })}>{t("browserExt.setup.step2.otherBrowser")}</button>}
        <button className={control} data-action="connect-browser" disabled={pending} onClick={() => onCheck(connectBrowser)}>{pending ? t("browserExt.setup.step2.connecting") : t("browserExt.setup.step2.connect")}</button>
      </>)}
      {stepItem(3, t("browserExt.setup.step3.title", { bot: botName }), t(MODE_NAME[approvalMode]), <>
        {/* No choice before the stored mode is in: the cards would show a default as if it were the bot's. */}
        {modeRead === "loading" ? <p role="status" data-mode-read="loading" className="text-ink-secondary">{t("browserExt.setup.step3.loading", { bot: botName })}</p>
          : modeRead === "failed" ? <div data-mode-read="failed" className="flex flex-col gap-2"><p role="alert" className="text-danger">{t("browserExt.setup.step3.failed", { bot: botName })}</p>{onModeRetry && <button className={control} data-action="mode-retry" onClick={onModeRetry}>{t("browserExt.setup.step3.retry")}</button>}</div>
          : <><p className="text-ink-secondary">{t("browserExt.setup.step3.body", { bot: botName })}</p>
        {wizard.changing ? modeSettings : modeCards}</>}
        {wizard.changing && onWizard && <button className={control} data-action="setup-keep" onClick={() => onWizard({ changing: false })}>{t("browserExt.setup.step3.keep")}</button>}
      </>)}
    </ol>}
    {/* Full access stays reachable to turn off while setup is back on step 1 or 2 (a disconnect), and once turned off the
        settings stay, so the owner can still choose between the other two. */}
    {/* A mode that could not be read (or a save not confirmed: Full may be on) shows its reason and Try again here too. */}
    {settingsPage && !noLimits && modeSettings}
    {!settingsPage && !noLimits && !finished && progress.step !== 3 && (modeRead === "failed" || (modeKnown && (approvalMode === "full" || keepSettings))) && modeSettings}
    {/* noSetup: the Browses with connect row is where the owner picks the profile (Authorize, Which Chrome?); no second picker. */}
    {!noSetup && replaced && <div data-rebind-profile className="flex flex-col gap-3 rounded-lg bg-card p-3"><p>Murage for Chrome has a new browser profile since you last connected. Choose it and {botName} carries on in your browser.</p>{status!.profiles.length === 1 && <button className={control} data-action="use-new-profile" disabled={pending} onClick={() => onProfile(status!.profiles[0]!.profileId)}>Use this browser profile</button>}</div>}
    {!noSetup && status && (status.profiles.length > 1 || (!profileId && status.profiles.length === 1) || replaced) && <label className="flex flex-col gap-2">Browser profile<select className={control} aria-label="Connected browser profile" value={replaced ? "" : profileId ?? ""} disabled={pending} onChange={event => onProfile(event.target.value)}><option value="" disabled>Choose a profile</option>{status.profiles.map(profile => <option key={profile.profileId} value={profile.profileId}>{profile.browser} · {profile.profileId.slice(0, 8)}</option>)}</select></label>}
    {connected && <>
      {more ? <p className="text-ink-secondary">{t("browser.more.share")}</p> : <p className="text-ink-secondary">Share a tab from the extension side panel. Resume here or in the side panel after checking the page. Private input stays paused until you choose to continue.</p>}
      {!inTab && !tasks.length && <p>No browser task is active. Ask {botName} to use a shared tab.</p>}
      {resumeNote && <p role="status" data-resume-note className="text-ink-secondary">{resumeNote}</p>}
      {tasks.filter(binding => !inTab || (binding.state !== "stopped" && Object.keys(binding.sites).length > 0)).map(binding => <div key={binding.bindingId} className="flex flex-col gap-3 rounded-lg border border-hairline p-3">
        {!inTab && binding.handoff && binding.state === "paused" && <div role="status" data-your-turn className="rounded-lg border-2 border-warning p-3"><p className="font-medium">{t("browserExt.yourTurn.title")}</p><p className="text-ink-secondary">{t("browserExt.yourTurn.chatReminder", { bot: botName })}</p></div>}
        {!inTab && <p role="status">{binding.state !== "stopped" && !status?.profiles.some(profile => profile.profileId === binding.profileId) ? t("browserExt.state.offline") : binding.state === "active" ? "Ready to work in shared tabs" : binding.state === "paused" && (binding.pausedReason === "connection_lost" || binding.pausedReason === "uncertain") ? t("browserExt.state.connectionLost") : binding.state === "paused" ? t("browser.chat.card.paused") : t("browserExt.owner.errorStopped")}</p>}
        {chatTitle?.(binding.threadId) && <p data-task-chat className="font-medium">{chatTitle(binding.threadId)}</p>}
        {binding.state === "paused" && !binding.handoff && status?.canResumeHere === true && status.profiles.some(profile => profile.profileId === binding.profileId) && status.profiles.find(profile => profile.profileId === binding.profileId)?.capabilities?.includes(APP_RESUME_CAPABILITY) !== true && <p role="status" data-extension-update className="text-ink-secondary">{t("browserExt.updateToResumeApp")}</p>}
        {binding.state === "paused" && status?.canResumeHere !== true && extensionNeedsUpdate(status?.profiles.find(profile => profile.profileId === binding.profileId)?.extensionVersion) && <p role="status" data-extension-update className="text-ink-secondary">{t("browserExt.updateToResume")}</p>}
        {!inTab && canResumeFromApp(status, binding) && <div className="flex flex-col gap-2">
          {(binding.outcomeUnknown === true || binding.pausedReason === "uncertain") && <p role="status" data-resume-hint className="text-ink-secondary">{t("browserExt.resume.uncertainHint")}</p>}
          <button className={control} data-action="resume" disabled={pending} onClick={() => onResume?.(binding.bindingId, binding.generation as number)}>{t("browserExt.resume.button")}</button>
        </div>}
        {!inTab && <div className="flex flex-wrap gap-2">{binding.state !== "stopped" && <button className={control} disabled={pending} onClick={() => onAction("stop", binding.bindingId)}>Stop</button>}{binding.state === "active" && <button className={control} disabled={pending} onClick={() => onAction("pause", binding.bindingId)}>Pause</button>}{binding.state === "stopped" && (threadId === undefined || binding.threadId === threadId) && !isPhoneClient() && onStartNew && startNewTaskRoute(status) && <button className={control} data-action="start-new-task" disabled={pending} onClick={() => onStartNew(binding.bindingId)}>{t("browser.cause.stopped.action")}</button>}</div>}
        {Object.entries(binding.sites).map(([origin, access]) => <label key={origin} className="flex min-w-0 flex-col gap-2"><span className="break-all">{origin}</span><select aria-label={`Site access for ${origin}`} className={control} disabled={pending} value={access} onChange={event => onSite(binding.bindingId, origin, event.target.value as ExtensionSiteAccess)}><option value="allow">Allow site access</option><option value="ask">Ask each time</option><option value="never">Never allow</option></select></label>)}
        {more && <p className="text-xs text-ink-secondary">{t("browser.more.siteNote", { name: botName })}</p>}
      </div>)}
      {!more && <p className="text-xs text-ink-secondary">Site access permits reading that site. It does not approve sending, posting or other changes.</p>}
    </>}
    {settings}
    {onOwnBrowser && <button className={control} disabled={pending} onClick={onOwnBrowser}>Use {botName}'s own browser</button>}
    {removedNote && <p role="status" className="text-ink-secondary">{removedNote}</p>}
    {onRemoveAsk && !removing && <button className={control} disabled={pending} onClick={onRemoveAsk}>Remove browser helper</button>}
    {removing && <div role="dialog" data-box-exempt="inline confirm inside a section" aria-label="Remove browser helper" className="flex flex-col gap-3 rounded-lg bg-card p-3">
      <label className="flex flex-col gap-2">Browser<select className={control} value={connectBrowser} disabled={pending} onChange={event => onConnectBrowser(event.target.value as Browser)}><option value="chrome">Chrome</option><option value="edge">Edge</option><option value="brave">Brave</option></select></label>
      <p>Remove Murage's helper registration for {BROWSER_NAMES[connectBrowser]}? Browser tasks must be stopped first.</p>
      {(status?.helper.shared?.[connectBrowser]?.length ?? 0) > 1 && <p>{browserList(connectBrowser, status?.helper.shared?.[connectBrowser])} share one helper registration on this computer, so removing it affects both.</p>}
      <p className="text-ink-secondary">This does not uninstall Murage for Chrome. Remove the extension itself from your browser's Extensions page. Murage only removes files it can prove it wrote.</p>
      <div className="flex flex-wrap gap-2"><button className={control} disabled={pending} onClick={() => onRemoveConfirm?.(connectBrowser)}>Remove helper</button><button className={control} disabled={pending} onClick={onRemoveCancel}>Cancel</button></div>
    </div>}
  </>;
  return <section aria-label={`${botName}'s browser connection`} className={`flex min-h-0 flex-col gap-3 text-sm text-ink ${more ? "" : "overflow-y-auto p-1"}`}>
    {!noSetup && <h3 className="font-medium">Use my Chrome</h3>}
    {/* q1026-browser-ui: in the Browser tab the Browses with connect row is the one setup; these steps never show there. */}
    {!noSetup&&botId&&!finished&&<BrowserPreflight botId={botId} route="chrome-extension" browser={connectBrowser}/>}
    {upgraded && <div role="status" className="flex items-start justify-between gap-2 rounded-lg bg-card p-3"><p>{botName} now works through Murage for Chrome. No more Allow prompts, and your tabs stay yours.</p>{onDismissUpgraded && <button className="rounded px-2 text-ink-secondary focus-visible:ring-2 focus-visible:ring-accent" aria-label="Dismiss" onClick={onDismissUpgraded}>×</button>}</div>}
    {more ? <>
      {failed}
      <button type="button" data-action="more" aria-expanded={more.open} aria-controls={`browser-more-${botId}`} onClick={more.onToggle} className="flex min-h-11 w-full items-center justify-between gap-2 border-t border-hairline/30 pt-2 text-left text-[13px] font-semibold focus-visible:ring-2 focus-visible:ring-accent">{t("browser.BrowserChoice.10")}<ChevronDown size={16} aria-hidden="true" className={`shrink-0 text-ink-secondary ${more.open ? "rotate-180" : ""}`} /></button>
      <div id={`browser-more-${botId}`} data-more hidden={!more.open}><div className="flex flex-col gap-3">{settingsRows}</div></div>
    </> : settingsRows}
  </section>;
}
/** Per bot, while the app is open: how the owner left More, and which need already opened it once. */
const moreOpen = new Map<string, boolean>(), moreShown = new Map<string, string>();
export function BrowserExtensionPanel({ bot, onChoose, noSetup = false, inTab = false, settingsPage = false }: { bot: Bot; noSetup?: boolean; inTab?: boolean; settingsPage?: boolean; onChoose?: (choice: {mode:'builtin'|'chrome-extension';profile?:string;browser?:'chrome'|'edge'|'brave'}) => void }) {
  const [status, setStatus] = useState<BrowserExtensionPanelStatus | null>(null);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [pending, setPending] = useState(false);
  const [connectBrowser, setConnectBrowser] = useState<Browser>(rememberedBrowser(bot));
  const [removing, setRemoving] = useState(false);
  const [resumeNote, setResumeNote] = useState("");
  const [removedNote, setRemovedNote] = useState("");
  const [upgraded, setUpgraded] = useState(() => upgradedToExtension.has(bot.id));
  const [wizard, setWizard] = useState<SetupWizard>(NO_WIZARD);
  useEffect(() => { setWizard(NO_WIZARD); }, [bot.id]);
  const onWizard = (change: Partial<SetupWizard>) => {
    if (change.added === true) rememberChromeOffer("added");
    setWizard(current => ({ ...current, ...change }));
  };
  useEffect(() => { if (status?.profiles?.length && !isPhoneClient()) rememberChromeOffer("added"); }, [status]);
  // Step 3 ticks on the mode the server stores for this bot; no flag is kept on this computer.
  const approval = useBrowserApprovalMode(bot, isPhoneClient());
  // Full access seen on during this visit: its settings stay reachable after it is turned off, until another bot opens.
  const [keepSettings, setKeepSettings] = useState(false);
  useEffect(() => { setKeepSettings(false); }, [bot.id]);
  useEffect(() => { if (approval.known && approval.mode === "full") setKeepSettings(true); }, [approval.known, approval.mode]);
  // r940: More opens by itself only for what waits for the owner in there: a mode that could not be read or saved, or approved sites a failed save changed.
  const noLimits = permissionModeOf(viewedTaskBot(bot)) === "unlimited";
  const [open, setOpen] = useState(() => moreOpen.get(bot.id) === true);
  const showMore = (next: boolean) => { moreOpen.set(bot.id, next); setOpen(next); };
  const needs = !inTab || !status || approval.read === "loading" ? undefined : [approval.read === "failed" && !noLimits && "mode", sitesLoweredIn(status) && "sites"].filter(Boolean).join();
  useEffect(() => {
    if (needs === undefined) return;
    if (needs && moreShown.get(bot.id) !== needs) showMore(true);
    moreShown.set(bot.id, needs);
  }, [bot.id, needs]);
  const epoch = useRef(0);
  const base = `/api/bots/${encodeURIComponent(bot.id)}/browser-extension`;
  useEffect(() => {
    let alive = true; const generation = ++epoch.current; let timer: ReturnType<typeof setTimeout>;
    setStatus(null); setError(""); setConnectionError(""); setPending(false);
    const refresh = async () => { try { const next = await api(base) as BrowserExtensionPanelStatus; if (alive && epoch.current === generation) { setStatus(next); setConnectionError(""); } } catch (cause) { if (alive) { setStatus(null); setConnectionError(cause instanceof Error ? cause.message : "Connection check failed. Try again."); } } finally { if (alive) timer = setTimeout(refresh, 2500); } };
    void refresh(); return () => { alive = false; epoch.current++; clearTimeout(timer); };
  }, [base]);
  const perform = async (operation: () => Promise<void>) => { const generation = epoch.current; setPending(true); setError(""); try { await operation(); } catch(cause) { if (epoch.current === generation) setError(cause instanceof Error ? cause.message : "Browser update failed. Try again."); } finally { if (epoch.current === generation) setPending(false); } };
  const action = (body: Record<string, unknown>) => perform(async () => { const generation = epoch.current; await api(base, { method: "POST", body: JSON.stringify(body) }); const next = await api(base) as BrowserExtensionPanelStatus; if (generation === epoch.current) setStatus(next); });
  // CHROME-RESUME-FROM-APP (U5, U6): the press names the generation shown; every press ends in a plain sentence, never a hang.
  const resume = (bindingId: string, generation: number) => perform(async () => {
    const generationSeen = epoch.current; setResumeNote("");
    try {
      const result = await api(base, { method: "POST", body: JSON.stringify({ action: "resume", bindingId, generation }) }) as BrowserExtensionPanelStatus & { code?: string };
      if (generationSeen !== epoch.current) return;
      setStatus(result);
      if (result.code === "resume_unconfirmed") setResumeNote(t("browserExt.resume.unconfirmed"));
    } catch (cause) {
      const key = (cause as { body?: { errorKey?: string } }).body?.errorKey;
      if (generationSeen === epoch.current) setResumeNote(key ? t(key as Parameters<typeof t>[0]) : cause instanceof Error ? cause.message : t("browserExt.owner.errorResumeFailed"));
      const next = await api(base).catch(() => null) as BrowserExtensionPanelStatus | null;
      if (next && generationSeen === epoch.current) setStatus(next);
    }
  });
  // Repair: remove only the owned registration this build cannot reuse, then connect again.
  const repair = (browser: Browser) => perform(async () => { const generation = epoch.current; await api(base, { method: "POST", body: JSON.stringify({ action: "remove", browser }) }); await api(base, { method: "POST", body: JSON.stringify({ action: "connect", browser }) }); const next = await api(base) as BrowserExtensionPanelStatus; if (generation === epoch.current) setStatus(next); });
  const remove = (browser: Browser) => perform(async () => {
    const generation = epoch.current;
    const result = await api(base, { method: "POST", body: JSON.stringify({ action: "remove", browser }) }) as BrowserExtensionPanelStatus & { removed?: { status: string; sharedBrowsers: string[] } };
    if (generation !== epoch.current) return;
    setRemoving(false); setStatus(result);
    setRemovedNote(result.removed?.status === "removed" ? `Removed the helper registration for ${browserList(browser, result.removed.sharedBrowsers)}.` : `No Murage helper registration was found for ${BROWSER_NAMES[browser]}.`);
  });
  // Pairing changes readiness only. An owner profile choice uses the same
  // preview and revision check as the always-visible picker.
  const patch = (body: Record<string, unknown>) => onChoose?.({ mode: body.useMyChrome === false ? 'builtin' : 'chrome-extension', profile: typeof body.browserExtensionProfileId === 'string' ? body.browserExtensionProfileId : undefined, browser: connectBrowser });
  return <BrowserExtensionPanelView threadId={bot.threadId} inTab={inTab} noLimits={noLimits} more={inTab ? { open, onToggle: () => showMore(!open) } : undefined} chatTitle={threadId => bot.tasks?.find(task => task.threadId === threadId)?.title} botId={bot.id} botName={bot.name} profileId={bot.browserExtensionProfileId} status={status} pending={pending} error={error || connectionError} connectBrowser={connectBrowser} onConnectBrowser={setConnectBrowser} onCheck={browser => void action({ action: "connect", browser })} onProfile={profileId => void patch({ useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: profileId })} onAction={(name, bindingId) => void action({ action: name, bindingId })} onResume={(bindingId, generation) => void resume(bindingId, generation)} resumeNote={resumeNote} onStartNew={bindingId => { const route = startNewTaskRoute(status); if (route) void perform(async () => { const generation = epoch.current; await api(route, { method: "POST", body: JSON.stringify({ bindingId, threadId: bot.threadId }) }); const next = await api(base) as BrowserExtensionPanelStatus; if (generation === epoch.current) setStatus(next); }); }} onSite={(bindingId, origin, access) => void action({ action: "site", bindingId, origin, access })}
    onOwnBrowser={onChoose && (() => void patch({ useMyChrome: false, browserTransport: null, browserExtensionProfileId: null }))}
    modeCards={approval.view(true)} modeSettings={approval.view()} approvalMode={approval.mode} modeKnown={approval.known} modeRead={approval.read} onModeRetry={approval.retry} keepSettings={keepSettings} wizard={wizard} onWizard={onWizard} noSetup={noSetup} settingsPage={settingsPage}
    settings={<><BrowserApprovedSites bot={bot} profileId={bot.browserExtensionProfileId} endedBindingIds={endedBindingIds(status)} sitesLowered={sitesLoweredIn(status)} connectionError={status ? "" : connectionError} /><BrowserActivityLog bot={bot} /></>} upgraded={upgraded} onDismissUpgraded={() => { upgradedToExtension.delete(bot.id); setUpgraded(false); }} removing={removing} removedNote={removedNote} onRepair={browser => void repair(browser)} onRemoveAsk={() => { setRemovedNote(""); setRemoving(true); }} onRemoveConfirm={browser => void remove(browser)} onRemoveCancel={() => setRemoving(false)} />;
}
