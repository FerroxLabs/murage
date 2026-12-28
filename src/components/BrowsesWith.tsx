// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The Browser tab's "Browses with" section (BROWSER-PROTOTYPE-1209 v2, MAIN-RULING 2026-12-09T15:56:23Z):
// three tiles, one connect row only while the chosen mode is not ready, and the screen-fallback select.
import { useEffect, useRef, useState } from "react";
import { Check, Compass, Globe, Puzzle } from "lucide-react";
import { t } from "@/lib/browser-words";
import { api, useStore, viewedTaskBot, type Bot } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { permissionModeOf } from "@/lib/permission-mode";
import type { ChatBrowser } from "@/lib/use-chat-browser";
import { liveBrowserCards } from "@/lib/browser-card";
import { isPhoneClient } from "@/lib/phone-client";
import { knownSurface } from "@/lib/surface";
import { browserModeOf } from "../../shared/browser-chat-state";
import { ConnectChromeSteps } from "./ConnectChromeSteps";

export type BrowseMode = "builtin" | "chrome-direct" | "chrome-extension";
/** The bot's stored mode; the same reading the server's browserSelection makes. */
export function browseMode(bot: Pick<Bot, "browserMode" | "useMyChrome" | "browserTransport">): BrowseMode {
  return bot.browserMode ?? (bot.useMyChrome ? bot.browserTransport === "extension" ? "chrome-extension" : "chrome-direct" : "builtin");
}
type ExtensionStatus = { profiles: { profileId: string; browser: string }[]; bindings?: { bindingId: string; threadId: string; profileId?: string; clientId?: string; state: string }[]; storeUrl?: string | null; extensionBuild?: "release" | "development" | "none"; helper?: { problem?: "repair" | "foreign" | "failed"; reason?: string } };
const INSTALL = "Install extension";
// Installation belongs to Chrome, so the hint survives tab and bot changes only in this renderer.
let installPressedThisSession = false;
// The Chrome the owner picked for a bot, until they authorize: closing the tab in between does not hand the choice to another one.
const pickedChrome = new Map<string, string>();
/** B11b (MAIN-RULING :23929): a release build with no store link opens no page on Install, so the row shows the server's own release
 * sentence (browser-extension-listing.ts browserExtensionSetupReason) with this row's button named in place of the old panel's. */
function noStoreLine(status: ExtensionStatus | null): string | undefined {
  const reason = status?.helper?.reason;
  if (status?.storeUrl || status?.extensionBuild !== "release" || !reason?.includes("Set up my browser below")) return undefined;
  return reason.replace("Set up my browser below", INSTALL);
}
// A real extension's hello names Chrome "chromium", as Edge's and Brave's do.
const chromeProfiles = (status: ExtensionStatus | null) => status?.profiles.filter(p => ["chrome", "chromium"].includes(p.browser.toLowerCase())) ?? [];
/** Ready = the bot can browse with this mode now. Mode 1 is Murage's own; its engine trouble shows in the live view. */
export function modeReady(mode: BrowseMode, bot: Pick<Bot, "browserExtensionProfileId">, directConnected: boolean, ext?: ExtensionStatus | "failed" | null): boolean {
  // "failed": the extension's status could not be read, so nothing says the pairing is live (fail closed).
  return mode === "builtin" || (mode === "chrome-direct" ? directConnected : !!bot.browserExtensionProfileId && ext !== "failed" && (!ext || ext.profiles.some(p => p.profileId === bot.browserExtensionProfileId)));
}
export type FallbackChoice = "ask" | "never";
export function fallbackChoice(bot: Pick<Bot, "hostComputerConsent">): FallbackChoice {
  return bot.hostComputerConsent === "declined" ? "never" : "ask";
}
const FALLBACK_CONSENT = { ask: "ask", never: "declined" } as const;

type Dispatch = ReturnType<typeof useStore>["dispatch"];
/** One click selects a mode: the server's revision + disclosure check stays, the client sends preview and confirm together (DESIGN-BROWSER-1026 section 7).
 * The mode is named, never "your-chrome": nothing re-picks it for the owner. Only the profile the owner picked is sent: the preview's
 * resolved profile (a lone Chrome, browser-mode-policy.ts extensionProfileForChoice) is never stored as a pairing before Authorize. */
export async function chooseBrowseMode(bot: Pick<Bot, "id">, choice: { mode: BrowseMode; profile?: string; browser?: string }, dispatch: Dispatch, live: () => boolean = () => true): Promise<Bot | undefined> {
  const base = `/api/bots/${encodeURIComponent(bot.id)}`;
  const q = new URLSearchParams({ mode: choice.mode, ...(choice.profile ? { profile: choice.profile } : {}), ...(choice.browser ? { browser: choice.browser } : {}) });
  const preview = await api(`${base}/browser-choice/preview?${q}`) as { destination: { mode: BrowseMode; profile?: string; browser?: string }; baseRevision: number; disclosure: { disclosureKey: string } };
  if (!live()) return undefined;
  const result = await api(base, { method: "PATCH", body: JSON.stringify({ browserChoice: { mode: preview.destination.mode, profile: choice.profile, browser: preview.destination.browser, baseRevision: preview.baseRevision, disclosureKey: preview.disclosure.disclosureKey } }) }) as { bot?: Bot };
  if (result?.bot) dispatch({ type: "botPatched", ...fromAnswer(result.bot), bot: result.bot });
  return result?.bot;
}
/** The owner's own press on a choice that waits: the server stops the running turn and the paused steps, then switches. */
export async function switchBrowserNow(bot: Pick<Bot, "id" | "name" | "selectionRevision">, dispatch: Dispatch): Promise<void> {
  const result = await api(`/api/bots/${encodeURIComponent(bot.id)}/browser-choice/switch-now`, { method: "POST", body: JSON.stringify({ baseRevision: bot.selectionRevision ?? 0 }) }) as { bot?: Bot; stopping?: boolean };
  if (result?.bot) dispatch({ type: "botPatched", ...fromAnswer(result.bot), bot: result.bot });
  if (result?.stopping) throw new Error(t("browser.stopping", { name: bot.name }));
}
/** The owner's own press starts a new task in place of the stopped one it was drawn for, never of one read afterwards: if that one was replaced
 *  meanwhile the server refuses. The server checks the chat too. */
export async function startChatAgain(botId: string, task: { bindingId: string; threadId: string }): Promise<void> {
  await api(`/api/bots/${encodeURIComponent(botId)}/browser-extension/start-task`, { method: "POST", body: JSON.stringify({ bindingId: task.bindingId, threadId: task.threadId }) });
}
export const SWITCH_SETTLING = new Set(["release_pending", "revision_changed"]);
const btn = "rounded-lg px-3 py-2 text-sm disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-accent";
export function BrowsesWith({ bot, directConnected, expanded = false, browser }: { bot: Bot; directConnected: boolean; /** The view fills the window: the chat and its card are not on screen. */ expanded?: boolean; /** The open chat's live state, the same one the line above the tab prints. */ browser: ChatBrowser }) {
  const { dispatch } = useStore();
  const mode = browseMode(bot);
  const ext = browser.status as ExtensionStatus | "failed" | null;
  const [pending, setPending] = useState(false);
  const [installPressed, setInstallPressed] = useState(installPressedThisSession);
  const [error, setError] = useState("");
  // The extension is in several browsers, or one that may not be Chrome: the owner picks one (DESIGN-BROWSER-1026 3.5 step 3); nothing is picked for them.
  const [picked, setPicked] = useState(pickedChrome.get(bot.id) ?? "");
  const base = `/api/bots/${encodeURIComponent(bot.id)}`;
  const waiting = bot.pendingBrowserChoice;
  const run = async (work: () => Promise<void>) => {
    setPending(true); setError("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); } finally { setPending(false); }
  };
  // The old connection still closing or a choice that moved meanwhile clears by itself (LEDGER B03/B15, ASTRA 41a74205ab H2): the switch
  // is tried again quietly with a fresh preview; the server's "still closing" / "just changed" sentences never reach the tab.
  // Authorize connection is the same choice, so it settles the same way (ASTRA 039de9df21 :19723 B03).
  // The tab closing ends the quiet retry: nothing is sent from a surface the owner no longer sees (OPUS/FABLE 376ce1d2fa Medium).
  const open = useRef(true);
  // Set in setup too: StrictMode's effect replay runs the cleanup once in development (ASTRA f0badb0936 High).
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const settled = async (choice: Parameters<typeof chooseBrowseMode>[1]) => {
    for (let tries = 1; ; tries++) {
      try { return await chooseBrowseMode(bot, choice, dispatch, () => open.current); }
      catch (cause) {
        if (!SWITCH_SETTLING.has((cause as { body?: { code?: string } })?.body?.code ?? "")) throw cause;
        if (tries >= 5) throw new Error("Couldn't switch yet. Try again.");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  };
  const select = (next: BrowseMode) => run(async () => {
    if (next === mode && !bot.pendingBrowserChoice) return;
    await settled({ mode: next, ...(next === "builtin" && bot.browserProfile ? { profile: bot.browserProfile } : {}), ...(next === "chrome-extension" ? { browser: "chrome", ...(waiting?.mode === next && waiting.profile ? { profile: waiting.profile } : {}) } : {}) });
  });
  const install = () => run(async () => {
    installPressedThisSession = true;
    setInstallPressed(true);
    await api(`${base}/browser-extension`, { method: "POST", body: JSON.stringify({ action: "connect", browser: "chrome" }) });
    // B16: the store page opens in Chrome itself (server opener), not the OS default browser; Chrome missing = its one plain line.
    if (status?.storeUrl) await api(`${base}/browser-choice/open-chrome`, { method: "POST", body: JSON.stringify({ page: "store" }) });
  });
  // Authorize = choose mode 3 with this Chrome profile: the same revision-checked choice stores the pairing (browser-mode-transition.ts toWrite).
  const authorize = () => run(async () => {
    const profile = chromeProfiles(status).find(p => p.profileId === chosen);
    if (!profile) throw new Error("Pick which Chrome first.");
    const next = await settled({ mode: "chrome-extension", profile: profile?.profileId, browser: "chrome" });
    if (!next?.browserExtensionProfileId && !next?.pendingBrowserChoice) throw new Error("Not authorized yet. Try again.");
    pickedChrome.delete(bot.id);
  });
  // The per-bot screen answer the server already reads (host-computer-consent); no new store.
  const setFallback = (choice: FallbackChoice) => dispatch({ type: "updateBot", botId: bot.id, patch: { hostComputerConsent: FALLBACK_CONSENT[choice] } });
  const status = ext === "failed" ? null : ext;
  const ready = modeReady(mode, bot, directConnected, ext);
  // One Chrome with the extension is the one meant until the owner has chosen one: it is chosen by itself and Authorize stays their press. A
  // Chrome they chose stays the choice: while it is away they choose again, and the one that is left is never put in its place.
  const seen = chromeProfiles(status), chose = picked || waiting?.profile || bot.browserExtensionProfileId;
  const chosen = chose ? seen.find(p => p.profileId === chose)?.profileId : seen.length === 1 ? seen[0]!.profileId : undefined;
  const choosing = !!chose || seen.length > 1;
  // The line above names a Chrome that is closed or waits for Allow, with its button. Install is for a bot that never had a Chrome, or one
  // whose Chrome was opened and still does not answer.
  const aboveSays = ["own", "closed", "allow", "debugging"].includes(browser.state.kind) || (browser.state.kind === "ready" && browser.state.direct) || (browser.state.kind === "offline" && !chromeProfiles(status).length);
  const installed = seen.length > 0;
  // A live card in the open chat says that a choice waits and has its button: one place says it.
  const cardSays = !expanded && !(isPhoneClient() || knownSurface() === "remote") && liveBrowserCards(bot.messages ?? [], browserModeOf(bot) === "chrome-direct").size > 0;
  const fallback = fallbackChoice(bot);
  const pausedIn = (status?.bindings ?? []).filter(binding => binding.state === "paused").map(binding => binding.threadId);
  const running = bot.busy || !!bot.tasks?.some(task => task.busy);
  const waitsFor = [...new Set((bot.tasks ?? []).filter(task => running ? task.busy : pausedIn.includes(task.threadId)).map(task => task.title))].join(" · ");
  const tiles = [
    ["builtin", Globe, `${bot.name}'s browser`, "Private · its own logins"],
    ["chrome-direct", Compass, "My Chrome", "Your logins · direct"],
    ["chrome-extension", Puzzle, "My Chrome + extension", "Your logins · one click to authorize"],
  ] as const;
  return <section data-browses-with>
    <div role="group" aria-label="Browses with" className="grid grid-cols-2 gap-2">
      {tiles.map(([key, Icon, label, description], n) => {
        const on = mode === key, switching = bot.pendingBrowserChoice?.mode === key;
        // Said only of a status that was read, and never while the owner's Off sends the bot to its own browser.
        const connected = on && browser.state.kind !== "own" && (key === "chrome-direct" ? directConnected : key === "chrome-extension" && !!ext && modeReady(key, bot, false, ext));
        return <button key={key} type="button" aria-pressed={on} disabled={pending} onClick={() => void select(key)}
          className={`min-h-16 rounded-lg border px-3 py-2 text-left focus-visible:ring-2 focus-visible:ring-accent ${n === 2 ? "col-span-2" : ""} ${on ? "border-accent bg-accent/10" : "border-hairline bg-card hover:border-accent/40"}`}>
          <span className="flex items-center gap-2 text-[13px] font-semibold text-ink">{on ? <Check size={14} className="text-accent" /> : <Icon size={14} />}{label}</span>
          <span className="mt-1 block text-xs text-ink-secondary">{key === "chrome-extension" && connected ? "Your logins" : description}{switching ? " · Switching…" : connected ? " · connected" : ""}</span>
        </button>;
      })}
    </div>
    {waiting && !cardSays && <div data-switch-row className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
      <span role="status" className="min-w-36 flex-1 text-ink-secondary">{running ? t("browser.queued", { name: bot.name }) : pausedIn.length ? t("browser.server.browser-mode-transition.4", { value0: bot.name }) : null}
        {waitsFor && <span className="block font-medium text-ink">{waitsFor}</span>}</span>
      <button disabled={pending} onClick={() => void run(() => switchBrowserNow(bot, dispatch))} className={`${btn} bg-accent text-accent-ink`}>{t("browser.chat.act.switch", { name: bot.name })}</button>
    </div>}
    {!ready && !aboveSays && !waiting && <div data-connect-row className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
      {mode === "chrome-direct"
        ? <><span className="min-w-36 flex-1 text-ink-secondary">Not connected yet. Chrome asks you to Allow once.</span><ConnectChromeSteps botId={bot.id} button={`${btn} bg-accent text-accent-ink`} /></>
        : ext === "failed"
          ? <span className="min-w-36 flex-1 text-ink-secondary">Not connected.</span>
          : !installed
          ? <><span role="status" className="min-w-36 flex-1 text-ink-secondary">
              {(status?.helper?.problem && status.helper.reason) ||
                (installPressed ? t("browserExt.panel.installHint") : noStoreLine(status) || "The Murage extension isn't in your Chrome yet.")}
            </span><button disabled={pending} onClick={() => void install()} className={`${btn} bg-accent text-accent-ink`}>{INSTALL}</button></>
          : <><span className="min-w-36 flex-1 text-ink-secondary">Extension installed.</span>
            {choosing && <select aria-label="Which Chrome?" value={chosen ?? ""} onChange={e => { pickedChrome.set(bot.id, e.target.value); setPicked(e.target.value); }} className="rounded-lg border border-hairline bg-card px-2 py-1 text-sm text-ink"><option value="">Which Chrome?</option>{chromeProfiles(status).map((p, n) => <option key={p.profileId} value={p.profileId}>Chrome {n + 1}</option>)}</select>}
            <button disabled={pending || !chosen} onClick={() => void authorize()} className={`${btn} bg-accent text-accent-ink`}>Authorize connection</button></>}
    </div>}
    {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    {bot.computer === undefined && <label className="mt-3 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-t border-hairline/30 pt-3 text-[13px] leading-5 text-ink"><span className="min-w-0 flex-[1_1_140px]">{t("browser.screen.label")}<span className="block text-xs text-ink-secondary">{t("browser.screen.note")}</span></span>
      {/* The words follow the open chat's level; the stored value is the same two and is never rewritten by that. */}
      <select aria-label={t("browser.screen.label")} value={fallback} disabled={pending} onChange={e => void setFallback(e.target.value as FallbackChoice)} className="max-w-full rounded-lg border border-hairline bg-card px-2 py-1 text-[13px] text-ink">
        <option value="ask">{t(permissionModeOf(viewedTaskBot(bot)) === "unlimited" || bot.hostComputerConsent === "allowed" ? "browser.screen.use" : "browser.screen.ask")}</option>
        <option value="never">{t("browser.screen.never")}</option>
      </select>
    </label>}
  </section>;
}
