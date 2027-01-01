import { useBrowserPopout } from "@/lib/use-browser-popout";
import '@/lib/settings-copy';
import { t } from '@/lib/i18n';
import { sw } from '@/lib/settings-words';
import { BrowsesWith, browseMode, chooseBrowseMode } from './BrowsesWith';
import { browserOwnerFields, browserInputFailure } from '@/lib/browser-owner-request';
import { StopTurn } from "./StopTurn";
import { BrowserCloseFailure } from './BrowserCloseFailure';
import { BrowserExtensionPanel } from "./BrowserExtensionPanel";
import { BrowserChatLine } from "./BrowserChatLine";
import { useChatBrowser } from "@/lib/use-chat-browser";
import { browserModeOf } from "../../shared/browser-chat-state";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { acceptBrowserGeneration, expectedStaleBrowserFrame } from "@/lib/browser-view-state";
import { Maximize2, RotateCcw, ExternalLink } from "lucide-react";
import { createPortal } from "react-dom";
import { TakeOverButton } from "./SidePanelHead";
import { api, useStore, type Bot } from "@/state/store";
import { findTask } from "@/lib/task-window";
import { BrowserLiveView, type LiveBrowserFrame } from "./BrowserLiveView";
import { describeDesktopOnlyRouteError, routeErrorFrom } from "@/lib/desktop-only-route-error";
/** Select value for "Use my Chrome"; "@" can never appear in a profile id. */
export const MY_CHROME = "@my-chrome";
/** The old "Use my browser" value: since 1.0.7 the same one choice. */
export const MY_BROWSER = "@my-browser";
/** The PATCH a browser choice sends, or null when it must be confirmed first.
 * "Use my Chrome" is one choice: the server picks Murage for Chrome when it is
 * paired and its Set up my browser step when it is not (browserTransport
 * "auto", server/user-chrome.ts useMyChromeRoute). */
export function browserChoicePatch(bot: Pick<Bot, "useMyChrome" | "browserTransport">, value: string): Record<string, unknown> | null {
  if (value === MY_CHROME || value === MY_BROWSER) return bot.useMyChrome ? {} : null;
  return { ...(bot.useMyChrome ? { useMyChrome: false } : {}), browserProfile: value || null };
}
/** The PATCH a confirmed "Use my Chrome" sends. */
export const USE_MY_CHROME_PATCH = { useMyChrome: true, browserTransport: "auto" } as const;
/** What choosing "Use my Chrome" means, said at the moment of choosing. */
export function MyChromeConsent({ botName, pending, onConfirm, onCancel }: { botName: string; pending: boolean; onConfirm: () => void; onCancel: () => void }) {
  return <div role="dialog" data-box-exempt="inline confirm inside a section" aria-label="Use my Chrome" className="flex flex-col gap-2 rounded-lg bg-card p-3 text-xs">
    <p className="text-sm text-ink">{botName} works in your Chrome, signed in as you, in a tab of its own.</p>
    <p className="text-ink-secondary">Murage connects through Murage for Chrome when it is installed, and shows you one step if it is not. With Murage for Chrome you choose which sites {botName} may use, and anything that sends, posts, buys or changes something asks you first. You can pause or stop at any time.</p>
    <p className="text-ink-secondary">Several bots can use your Chrome through Murage for Chrome at once, each in tabs of its own, and your own tabs stay yours.</p>
    <p className="text-ink-secondary">A copy of Murage without Murage for Chrome uses Chrome's remote debugging instead, when it is on: Chrome asks you to Allow it, and one bot at a time can use it.</p>
    <div className="flex gap-2"><button disabled={pending} onClick={onConfirm} className="rounded-lg bg-accent px-3 py-2 text-sm text-accent-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">Use my Chrome</button><button onClick={onCancel} className="rounded-lg bg-control px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-accent">Cancel</button></div>
  </div>;
}
/** A bot still on Chrome's remote debugging (chosen before 1.0.15): the one
 * step that moves it to Murage for Chrome, whose panel then offers Set up my
 * browser. Without it an owner whose extension was never set up had no way to
 * reach that step from here. */
export function RemoteDebuggingUpgrade({ botName, pending, onSwitch }: { botName: string; pending: boolean; onSwitch: () => void }) {
  return <div role="status" data-remote-debugging-upgrade className="rounded-lg bg-card p-3 text-xs text-ink-secondary"><p>{botName} is using your Chrome through remote debugging, which needs your Allow and serves one bot at a time. Murage for Chrome needs no Allow prompt, shares only the tabs you pick, and lets several bots use your Chrome.</p><button disabled={pending} onClick={onSwitch} className="mt-2 rounded bg-control px-2 py-1 text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">Set up Murage for Chrome</button></div>;
}
/** Why the browser choice just made did not happen, right under the picker
 * where the owner made it, with the step that fixes it. A working bot gets a
 * Stop button; any other refusal names its own fix in its words. */
export function BrowserChoiceRefusal({ botName, refusal, busy, onStop }: { botName: string; refusal: string; busy: boolean; onStop: () => void }) {
  if (!refusal) return null;
  return <div role="alert" data-browser-choice-refusal className="rounded-lg border border-danger/30 p-2 text-xs text-danger"><p>{refusal}</p>{busy && <button onClick={onStop} className="mt-2 rounded bg-control px-2 py-1 text-ink focus-visible:ring-2 focus-visible:ring-accent">Stop {botName}</button>}</div>;
}
/** The live view's words for the owner's Chrome while its first connection waits. */
export const WAITING_FOR_CHROME = "Waiting for Chrome: click Allow.";
type Status = { selectionRevision?: number; sessionKey?: string; closing?: boolean; closeFailed?: boolean; owned?: boolean; canReclaim?: boolean; generation: number; held: boolean; connected: boolean; protectedDocument: boolean; protectedReason?: "owner-input" | "sensitive-page" | null; url: string; notRunning?: boolean; problem?: string; problemCode?: string; waitingForChrome?: boolean; control?: number };
/** The locked-page note, in the owner's words: why the bot cannot use the page. Sean 1.0.20 ruling: the owner is never asked to
 * hand the browser back; the page stays as it is and the bot goes on in a new blank tab of its own. */
export function ProtectedBrowserNotice({ botName, reason, held, pending, onReopen }: { botName: string; reason?: Status["protectedReason"]; held: boolean; pending: boolean; onReopen: () => void }) {
  const why = reason === "sensitive-page"
    ? `${botName} can't use this page because it has a password, code or card field, an embedded frame, or content Murage can't check. ${botName} goes on in a new blank tab of its own and never reads this page.`
    : `${botName} can't use this page because you typed or clicked in it. The page stays yours: ${botName} goes on in a new blank tab of its own.`;
  return <div role="status" className="browser-protected-notice rounded-lg bg-card p-3 text-xs text-ink-secondary">{why}<button disabled={!held || pending} onClick={onReopen} className="mt-2 flex items-center gap-2 rounded bg-control px-2 py-1 text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"><RotateCcw size={12} />Reopen blank page</button></div>;
}
/** The bot's browser stopped answering and no page lock is showing: the one
 * step that restarts it, offered where the owner is already looking. */
export function BrowserRestartNotice({ botName, held, pending, onReopen }: { botName: string; held: boolean; pending: boolean; onReopen: () => void }) {
  return <div role="status" className="rounded-lg bg-card p-3 text-xs text-ink-secondary">{held ? `Reopen a blank page to restart ${botName}'s browser.` : `Take over, then reopen a blank page to restart ${botName}'s browser.`}<button disabled={!held || pending} onClick={onReopen} className="mt-2 flex items-center gap-2 rounded bg-control px-2 py-1 text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"><RotateCcw size={12} />Reopen blank page</button></div>;
}
/** The bot's browser engine is not running (often after it stopped while
 * idle and could not start again in time). Its own state, never a page lock:
 * the one step is Restart browser, with no need to take control first. */
export function BrowserNotRunningNotice({ botName, pending, onRestart }: { botName: string; pending: boolean; onRestart: () => void }) {
  return <div role="status" className="rounded-lg bg-card p-3 text-xs text-ink-secondary">{`${botName}'s browser is not running. Restart it to give ${botName} its browser back.`}<button disabled={pending} onClick={onRestart} className="mt-2 flex items-center gap-2 rounded bg-control px-2 py-1 text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent"><RotateCcw size={12} />Restart browser</button></div>;
}
/** The panel's alerts. A refused browser choice ("only one bot at a time")
 * is the person's answer and comes first, on its own: a connection problem
 * (a timed-out engine) used to replace it in the one alert box. */
export function BrowserPanelAlerts({ refusal, problem }: { refusal: string; problem: string }) {
  return <>
    {refusal && <div role="alert" className="rounded-lg border border-danger/30 p-2 text-xs text-danger">{refusal}</div>}
    {problem && <div role="alert" className="rounded-lg border border-danger/30 p-2 text-xs text-danger">{problem}</div>}
  </>;
}
/** Linux AppImage: Ubuntu allows Chrome's sandbox only under an AppArmor
 * rule. Enable browser asks for the system's administrator prompt to add it;
 * closing the prompt leaves the message above as it was. */
export function BrowserSandboxEnable({ pending, note, onEnable }: { pending: boolean; note: string; onEnable: () => void }) {
  return <div role="status" className="rounded-lg bg-card p-3 text-xs text-ink-secondary"><button disabled={pending} onClick={onEnable} className="flex items-center gap-2 rounded bg-control px-2 py-1 text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">{pending ? "Waiting for the administrator prompt" : "Enable browser"}</button>{note && <p className="mt-2">{note}</p>}</div>;
}
/** The refusal code the server sends when Enable browser can fix it. */
export const BROWSER_SANDBOX_ENABLE_CODE = "browser_sandbox_enable";
type UnifiedBrowserPanelProps = { bot: Bot; popout?: boolean; size?: "compact" | "expanded"; onExpand?: () => void; control?: unknown; controlPending?: boolean; onControl?: unknown; /** Where the panel's head shows Take over; without it the button stands beside its state. */ controlSlot?: HTMLElement | null; onCollapse?: () => void; onStatus?: (status: Status | null) => void };
/** F32 Q3 (MAIN-RULING 2026-12-01T12:29:44Z): the route line of the conversation being viewed, from the server's record. */
export function panelRouteLine(bot: Pick<Bot, "threadId" | "tasks" | "extraTasks">): string | undefined {
  return findTask(bot, bot.threadId)?.routeLine?.text || undefined;
}
/** The Browser panel's header: the same line the reply shows, so the panel never contradicts it. On a stepped-down turn the extension
 * panel keeps its place under it, with no live view of the bot's own browser. */
export function BrowserRouteLineHeader({ text, popout }: { text: string | undefined; popout?: boolean }) {
  return text ? <p role="status" data-route-line title={popout ? text : undefined} className="text-sm text-ink">{text}</p> : null;
}
/** The Browser tab: what the open chat is connected to, the live view and its controls, then "Browses with"; a paired extension has no
 *  live view, so its settings come last. */
export function UnifiedBrowserPanel(props: UnifiedBrowserPanelProps) {
  const { dispatch, state } = useStore();
  const { bot } = props;
  const mode = browseMode(bot);
  const [directConnected, setDirectConnected] = useState(false);
  const [choiceError, setChoiceError] = useState("");
  useEffect(() => { setDirectConnected(false); setChoiceError(""); }, [bot.id, mode]);
  const browser = useChatBrowser(bot, bot.threadId, !props.popout);
  // In the tab the owner's Chrome has a page to show only once it let Murage in; until then the line above says what to do. A page the owner
  // has taken stays, with its Hand back, and so does the page of a bot whose next browser still waits.
  const noPage = !props.popout && browserModeOf(bot) === "chrome-direct" && !browser.held && ["closed", "allow", "debugging", "unknown"].includes(browser.state.kind);
  useEffect(() => { if (noPage) setDirectConnected(false); }, [noPage]);
  // Mode 3 before it is authorized: the connect row below is the one way in, so the extension's own setup steps stay off the surface.
  // The main window can switch chats while the pop-out still shows this browser.
  const mounted = props.popout ? bot.tasks?.filter(task => task.busy && task.browserMounted) : undefined;
  const task = mounted?.length === 1 ? mounted[0] : undefined;
  const routeHeader = <>
    {task && Number.isSafeInteger(task.turnStartedAt) && <>
      <StopTurn alone noHeader bot={{ id: bot.id, threadId: task.threadId, busy: true, turnStartedAt: task.turnStartedAt }} />
      {state.error && <p role="alert" className="text-sm text-danger">{state.error}</p>}
    </>}
    <BrowserRouteLineHeader text={panelRouteLine(bot)} popout={props.popout} />
  </>;
  const live = noPage ? null : mode !== "chrome-extension" ? <LegacyBrowserPanel key={`${bot.id}:${mode}`} {...props} routeHeader={props.popout ? routeHeader : undefined} onStatus={status => setDirectConnected(!!status?.connected)} />
    : bot.browserExtensionProfileId ? <BrowserExtensionPanel key={`${bot.id}:${mode}`} bot={bot} noSetup inTab={!props.popout} onChoose={props.popout ? choice => { setChoiceError(""); void chooseBrowseMode(bot, choice, dispatch).catch(cause => setChoiceError(cause instanceof Error ? cause.message : String(cause))); } : undefined} />
    : <p role="status" data-live-placeholder className="rounded-xl border border-hairline p-6 text-center text-sm text-ink-secondary">Connect below to watch {bot.name} in your Chrome.</p>;
  const settingsLast = !props.popout && mode === "chrome-extension" && !!bot.browserExtensionProfileId;
  const tab = <>
    {(!props.popout || mode === "chrome-extension") && routeHeader}
    {!props.popout && <BrowserChatLine key={`line:${bot.id}`} bot={bot} browser={browser} />}
    {!settingsLast && live}
    {choiceError && <p role="alert" className="text-xs text-danger">{choiceError}</p>}
    {!props.popout && <BrowsesWith key={bot.id} bot={bot} directConnected={mode === "chrome-direct" && directConnected} expanded={props.size === "expanded"} browser={browser} />}
    {settingsLast && live}
  </>;
  // The tab scrolls as one: in a short window no part of it is squeezed away.
  return props.popout ? tab : <div data-browser-tab className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto *:shrink-0">{tab}</div>;
}
export function LegacyBrowserPanel({ bot, size = "compact", onExpand, popout = false, onStatus, routeHeader, controlSlot }: UnifiedBrowserPanelProps & { routeHeader?: ReactNode }) {
  const view = useBrowserPopout(bot.id, popout);
  const [status, setStatus] = useState<Status | null>(null);
  const [frame, setFrame] = useState<LiveBrowserFrame | null>(null);
  const [address, setAddress] = useState("");
  const [pageText, setPageText] = useState("");
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [canEnable, setCanEnable] = useState(false);
  const [enableNote, setEnableNote] = useState("");
  const [pending, setPending] = useState(false);
  const current = useRef<Status | null>(null);
  const epoch = useRef(0);
  const queue = useRef(Promise.resolve());
  const queueSize = useRef(0);
  const base = `/api/bots/${encodeURIComponent(bot.id)}/browser`;
  const accept = (next: Status) => {
    if (!acceptBrowserGeneration(current.current?.generation, next?.generation)) return;
    if (current.current && next.generation !== current.current.generation) setFrame(null);
    current.current = next; setStatus(next); onStatus?.(next);
  };
  useEffect(() => {
    let alive = true; const identity = ++epoch.current;
    current.current = null; setStatus(null); onStatus?.(null); setFrame(null); setAddress(""); setError(""); setConnectionError("");
    let timer: ReturnType<typeof setTimeout>;
    let lastStatus = 0;
    const poll = async () => {
      try {
        if (!current.current || Date.now() - lastStatus > 1000) {
          const next = await api(base) as Status;
          if (!alive) return;
          accept(next); lastStatus = Date.now();
        }
        const generation = current.current!.generation;
        let next: LiveBrowserFrame | null;
        try { next = await api(`${base}/frame?generation=${generation}`) as LiveBrowserFrame | null; }
        catch (cause) { if (expectedStaleBrowserFrame(cause)) { lastStatus = 0; return; } throw cause; }
        if (!alive || epoch.current !== identity || current.current?.generation !== generation) return;
        // The Enable browser note stays until a page actually shows.
        setConnectionError(""); setCanEnable(false); if (next) setEnableNote("");
        if (next?.generation === generation) setFrame(old => old?.seq === next.seq ? old : next);
      } catch (cause) {
        if (alive) { onStatus?.(null); setConnectionError(describeDesktopOnlyRouteError(cause instanceof Error ? routeErrorFrom(cause) : { message: "Browser connection unavailable" })); setCanEnable(cause instanceof Error && routeErrorFrom(cause).code === BROWSER_SANDBOX_ENABLE_CODE); setFrame(null); lastStatus = 0; }
      } finally { if (alive) timer = setTimeout(poll, document.hidden || current.current?.waitingForChrome ? 1000 : 100); }
    };
    void poll();
    return () => { alive = false; epoch.current++; clearTimeout(timer); };
  }, [base, bot.browserProfile, bot.useMyChrome]);
  const enableBrowser = async () => {
    setPending(true); setEnableNote("");
    try {
      const result = await api("/api/browser/linux-sandbox/enable", { method: "POST", body: "{}" }) as { outcome?: string };
      // Enabled: the next poll asks Chrome again and the browser comes up.
      if (result.outcome !== "enabled") setEnableNote("The administrator prompt was closed, so nothing changed.");
    } catch (cause) { setEnableNote(cause instanceof Error ? cause.message : "Enable browser failed"); }
    finally { setPending(false); }
  };
  const action = async (name: string, extra: Record<string, unknown> = {}) => {
    const identity = epoch.current; setPending(true); setError("");
    try {
      const next = await api(base, { method: "POST", body: JSON.stringify({ action: name, generation: current.current?.generation, control: current.current?.control, ...browserOwnerFields(current.current), ...extra }) }) as Status;
      if (identity === epoch.current && next?.generation) accept(next);
    } catch (cause) { if (identity === epoch.current) setError(describeDesktopOnlyRouteError(cause instanceof Error ? routeErrorFrom(cause) : { message: "Browser action failed" })); }
    finally { if (identity === epoch.current) setPending(false); }
  };
  const input = (event: Record<string, unknown>) => {
    const generation = current.current?.generation, identity = epoch.current, selection = browserOwnerFields(current.current);
    if (!current.current?.held || current.current.owned === false || current.current.closing || pending) return;
    if (queueSize.current >= 24) { setError("Input is catching up. Wait a moment before typing again."); return; }
    queueSize.current++;
    queue.current = queue.current.then(async () => {
      if (epoch.current !== identity || current.current?.generation !== generation) return;
      await api(base, { method: "POST", body: JSON.stringify({ action: "input", generation, event, ...selection }) });
    }).catch(cause => { if (epoch.current === identity) setError(browserInputFailure(cause instanceof Error ? routeErrorFrom(cause) : {})); }).finally(() => { queueSize.current--; });
  };
  const yours = browserModeOf(bot) === "chrome-direct";
  // Chrome let Murage in but its page did not come: the server waits for the owner's Try again (browser-control.ts).
  const attachFailed = yours && !!status?.problem && !status.connected && !status.waitingForChrome && !status.closing && !status.closeFailed;
  const previewRatio = frame && frame.height > 0 ? frame.width / frame.height : 1.6;
  const driveButton = <TakeOverButton title={!status?.held ? sw("browser.takeOverTip") : undefined} disabled={!status || status.closing || pending || (status.held && status.owned === false && !status.canReclaim)} onClick={() => void action(status?.held && status.owned === false ? "reclaim" : status?.held ? "release" : "take")}>{pending ? "Please wait…" : status?.held && status.owned === false ? "Take over here" : status?.held ? t('browser.handback') : sw("browser.takeOver")}</TakeOverButton>;
  const control = !status?.closeFailed && <div className="flex flex-wrap items-center justify-between gap-2"><span role="status" className="text-xs text-ink-secondary">{status?.notRunning ? "Not running" : status?.waitingForChrome ? "Waiting for Chrome" : connectionError || status?.problem ? "Unavailable" : status?.connected ? (bot.useMyChrome ? "Connected to your Chrome" : "Live") : "Disconnected"} · {status?.held ? "Human control" : "Bot control"}</span>{controlSlot ? createPortal(driveButton, controlSlot) : driveButton}</div>;
  const notices = <>
    {status?.closeFailed && <BrowserCloseFailure botName={bot.name} pending={pending} onRestart={() => void action("restart")} />}
    {!status?.closing && status?.notRunning && !bot.useMyChrome && status.owned !== false && <BrowserNotRunningNotice botName={bot.name} pending={pending} onRestart={() => void action("restart")} />}
    {!status?.closing && !bot.useMyChrome && status?.problem && status.problemCode !== BROWSER_SANDBOX_ENABLE_CODE && !status.notRunning && !status.protectedDocument && status.owned !== false && <BrowserRestartNotice botName={bot.name} held={status.held} pending={pending} onReopen={() => void action("reopen")} />}
    {!status?.closing && status?.protectedDocument && <ProtectedBrowserNotice botName={bot.name} reason={status.protectedReason} held={status.held} pending={pending} onReopen={() => void action("reopen")} />}
    {view.available && !view.open && <button disabled={view.busy} onClick={() => void view.toggle()} className="flex items-center gap-2 rounded-lg bg-control px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"><ExternalLink size={14} />{t("browser.popout")}</button>}
    {view.error && <p role="status" className="text-xs text-ink-secondary">{view.error}</p>}
    <BrowserPanelAlerts refusal="" problem={bot.useMyChrome ? (error || attachFailed ? "Chrome did not connect." : "") : error || (status?.closeFailed ? "" : connectionError || status?.problem || "")} />
    {attachFailed && !popout && <button disabled={pending} onClick={() => void action("retry")} className="self-start rounded-lg bg-control px-3 py-2 text-sm text-ink disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">{t("browser.retry")}</button>}
    {((canEnable && connectionError) || (!connectionError && status?.problemCode === BROWSER_SANDBOX_ENABLE_CODE)) && <BrowserSandboxEnable pending={pending} note={enableNote} onEnable={() => void enableBrowser()} />}
  </>;
  const content = <>
    {routeHeader}
    <div className="flex items-center justify-between gap-2 text-sm">{controlSlot ? <span /> : <span>{yours ? t("browser.yourChrome") : `${bot.name}'s browser`}</span>}{size === "compact" && onExpand && <button aria-label="Expand browser" className="rounded p-2 focus-visible:ring-2 focus-visible:ring-accent" onClick={onExpand}><Maximize2 size={16} /></button>}</div>
    <form className="flex min-w-0 gap-2" onSubmit={e => { e.preventDefault(); void action("navigate", { url: address }); }}>
      <input aria-label="Web address" value={address} onChange={e => setAddress(e.target.value)} placeholder={status?.url || "https://example.com"} disabled={!status?.held || status.closing || pending} className="min-w-0 flex-1 rounded-lg bg-inset px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent" />
      <button disabled={!status?.held || status.closing || pending || !address.trim()} className="rounded-lg bg-control px-3 text-sm disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">Go</button>
    </form>
    {view.open ? <p role="status" className="rounded-xl border border-hairline p-6 text-sm text-ink-secondary">{t("browser.popoutShown")} · <button disabled={view.busy} onClick={() => void view.toggle()} className="rounded underline focus-visible:ring-2 focus-visible:ring-accent">{t("browser.bringBack")}</button></p> : <div className="browser-live-frame relative overflow-hidden rounded-xl border border-hairline" style={popout ? ({ "--browser-preview-ratio": previewRatio } as CSSProperties) : undefined}><BrowserLiveView frame={frame} generation={status?.generation ?? 0} held={!!status?.held && status.owned !== false && !status.closing && !pending} onInput={input} />{!frame && <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-ink-secondary" role="status">{status?.closeFailed ? "Restart to continue" : status?.closing ? "Restarting browser…" : status?.notRunning ? "Browser not running" : status?.waitingForChrome ? WAITING_FOR_CHROME : bot.useMyChrome && (connectionError || status?.problem) ? "Chrome did not connect." : connectionError || status?.problem ? "Browser unavailable" : status?.connected ? "Waiting for the page…" : "Connecting to browser…"}</div>}</div>}
    {status?.held && !status.closing && status.owned !== false && <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if(pageText){input({type:"input_keyboard",eventType:"char",text:pageText});setPageText("");} }}>
      <input type="password" autoComplete="off" aria-label="Text for focused browser field" placeholder="Focus a page field, then type here" maxLength={100} value={pageText} onChange={event => setPageText(event.target.value)} className="min-w-0 flex-1 rounded-lg bg-inset px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent" />
      <button disabled={!pageText || pending} className="rounded-lg bg-control px-3 text-sm disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent">Send text</button>
    </form>}
    {!popout && control}
    {popout ? <div className="browser-popout-notices">{notices}</div> : notices}
  </>;
  const panel = <div className="browser-panel flex min-h-0 flex-col gap-3 overflow-y-auto p-1">{content}</div>;
  if (!popout) return panel;
  return <div className="browser-popout-panel">
    <div className="browser-popout-scroll" role="region" aria-label="Browser view" tabIndex={0}>{panel}</div>
    {control && <footer className="browser-popout-footer">{control}</footer>}
  </div>;
}
