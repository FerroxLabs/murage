// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP4: "This computer" / "Cloud home". Shown ONLY when the desktop Cloud flag is on (main registers the cloud-home
// channels only then; loadCloudWorkspace turns a rejection into "off"), and never inside the Cloud window itself.
// 1.0.23 (Sean's top bar): the Cloud flag is not a Cloud plan. The strip shows only for an owner with Cloud in hand, as main
// reports it: a paired home, a Connect under way for an account that owns a Cloud home (a My Cloud link starts one in main), a
// computer that was disconnected, or a Connect/Disconnect just done on the panel. A link by itself proves nothing: it only makes the switch read main again.
// BUYCONNECT G2 (MC63 2026-12-02) replaces that gate: whenever Cloud is offered (main's live gate is on) the strip shows a
// "Murage Cloud" entry, so the welcome mail's "press Murage Cloud" is never a dead end. Not connected: it shows Connect my Cloud and
// Get Murage Cloud. Connected: it opens the Cloud. G12: with a connected Cloud the strip also has Manage plan (the site's billing page).
// "This computer" is the app as it is. "Cloud home" opens the Cloud window for your one paired home, or
// shows the Cloud home view (the Connect panel) IN PLACE of the app, never stacked above it. E1 (PARITYFIX): with one paired
// home the panel is skipped, so once that home opens and says an engine it has is signed out, the Cloud home view opens too.
// On a Mac the strip is the top of the window: it leaves the inset window buttons their room and moves the window; hidden, the same band stays
// (WindowTopInset). The segments are not clipped by their group, so a keyboard focus ring shows whole (inside the button) and only on :focus-visible.
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { arrowFocus } from "@/lib/arrow-focus";
import { cloudCopy } from "@/lib/cloud-copy";
import { openedInBrowser } from "@/lib/open-external";
import { cloudChoiceAction, cloudHomeBridge, loadCloudWorkspace, type CloudHomeBridge, type CloudWorkspace } from "@/lib/cloud-workspace";
import { CloudReconnectingBannerView, REATTACH_POLL_MS, RECONNECT_GRACE_MS } from "./CloudUnreachableBanner";
import type { SignInRequest } from "./EngineSignIns";
// The Connect panel (and its engine sign-ins) opens on a click, so it loads then, not with the first paint.
const ConnectHome = lazy(() => import("./ConnectHome").then((module) => ({ default: module.ConnectHome })));

export type WorkspaceView = "computer" | "cloud";

/**
 * The app's rail and main view while the Cloud home view stands over them: inert, so Tab, clicks and screen readers cannot reach
 * what is covered. `display: contents` keeps them laid out as direct children of App's main area.
 */
export function AppUnderCloud({ covered, children }: { covered: boolean; children: ReactNode }) {
  return <div data-app-under-cloud="" style={{ display: "contents" }} inert={covered || undefined}>{children}</div>;
}

/**
 * The top of the window when the strip is hidden: on a Mac the inset window buttons still need their room and the window still
 * needs a handle, so the strip's own band stays (same height, no switch in it). Elsewhere the window's own title bar is the top.
 */
export function WindowTopInset({ macInset }: { macInset: boolean }) {
  if (!macInset) return null;
  return (
    <div data-window-inset="" data-window-drag="" className="flex min-h-11 shrink-0 items-center gap-2 px-3 py-2">
      <div data-window-buttons-space="" aria-hidden="true" className="w-[68px] shrink-0 self-stretch" />
    </div>
  );
}

/** G12: the site's billing page for this app's control plane, or null when main named no plain https site. */
export function billingUrl(site: string | undefined): string | null {
  if (!site) return null;
  try { const url = new URL(site); return url.protocol === "https:" && url.origin === site ? `${url.origin}/home/billing` : null; } catch { return null; }
}

export function WorkspaceSwitchView({ view, onComputer, onCloud, macInset = false, inSidebar = false, onManagePlan }: { view: WorkspaceView; onComputer(): void; onCloud(): void; macInset?: boolean; /** In the sidebar's top row instead of the strip across the window. */ inSidebar?: boolean; onManagePlan?(): void }) {
  // Beside a Mac's window buttons the two names need every pixel: 193 of the 195 there are in a 280px sidebar (Inter).
  const base = (inSidebar && macInset ? "px-1.5 " : "px-2 ") + "min-w-0 truncate rounded-[7px] text-[12px] font-medium leading-6 relative before:absolute before:-inset-y-1 before:inset-x-0 before:content-['']";
  const tone = (on: boolean) => (on ? "bg-raised text-ink shadow-[var(--ui-tab-shadow)]" : "bg-transparent text-ink-secondary hover:text-ink");
  return (
    <div data-workspace-strip="" data-window-drag={macInset ? "" : undefined} className={`flex min-h-11 shrink-0 items-center ${inSidebar && macInset ? "pl-3 pr-1" : "gap-2 px-3"} ${inSidebar ? "" : "border-b border-[var(--lk-line)] bg-panel"}`}>
      {macInset ? <div data-window-buttons-space="" aria-hidden="true" className="w-[68px] shrink-0 self-stretch" /> : null}
      <div role="group" aria-label="Workspace" onKeyDown={(event) => arrowFocus(event, "button")} className="inline-flex min-w-0 gap-px rounded-[10px] bg-[var(--trough)] p-0.5">
        <button type="button" aria-pressed={view === "computer" ? "true" : "false"} onClick={onComputer} className={`${base} ${tone(view === "computer")}`}>{cloudCopy.switchComputer}</button>
        <button type="button" aria-pressed={view === "cloud" ? "true" : "false"} onClick={onCloud} className={`${base} ${tone(view === "cloud")}`}>{cloudCopy.switchCloudHome}</button>
      </div>
      {onManagePlan ? <button type="button" data-manage-plan="" onClick={onManagePlan} className="text-[13px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{cloudCopy.managePlan}</button> : null}
    </div>
  );
}

/**
 * `onViewChange(true)` while the Cloud home view stands in for the app. `cloudSlot` is where that view goes: App's layer over
 * its main area, under its dialogs, rings and toasts. Without a slot the view follows the strip (order-last: where the main area sits).
 */
export function WorkspaceSwitch({ bridge = cloudHomeBridge(), macInset = false, onViewChange, cloudSlot = null, homeSlot = null, onManagePlan }: { bridge?: CloudHomeBridge; macInset?: boolean; /** The sidebar's top row, while it shows: the switch and the window buttons' room go there (1.0.28). */ homeSlot?: HTMLElement | null; /** Told how to open the plan's page while the switch sits in the sidebar. */ onManagePlan?(open: (() => void) | null): void; onViewChange?(cloud: boolean): void; cloudSlot?: HTMLElement | null }) {
  const [workspace, setWorkspace] = useState<CloudWorkspace>({ enabled: false });
  const [view, setView] = useState<WorkspaceView>("computer");
  // What the last read of main said: the control plane answered 410 use_connect (this app is too old to connect).
  const [updateNeeded, setUpdateNeeded] = useState(false);
  const [site, setSite] = useState<string | undefined>(undefined);
  const [error, setError] = useState("");
  const [openingHome, setOpeningHome] = useState<string | null>(null);
  const [signInRequest, setSignInRequest] = useState<SignInRequest | null>(null);
  const reload = useCallback(() => { void loadCloudWorkspace(bridge).then(setWorkspace); }, [bridge]);
  useEffect(() => { reload(); }, [reload]);
  useEffect(() => bridge?.onLive?.(() => reload()), [bridge, reload]);
  // This computer was disconnected (from the Cloud window's Settings, or from My Cloud): show the Connect panel.
  useEffect(() => bridge?.onShowConnect?.(() => { reload(); setView("cloud"); }), [bridge, reload]);
  // The Cloud window asked for a new bot's engine sign-in: show the Connect panel, which opens it.
  useEffect(() => bridge?.onSignInRequested?.((request) => { reload(); setView("cloud"); setSignInRequest(request); }), [bridge, reload]);
  // A Cloud link main handled (connect-cloud, a door link, an open-cloud for a home not connected here): show the card.
  // A link is not proof of Cloud: read main again (a My Cloud link has started a Connect there, a door link paired a home).
  const [linkSeen, setLinkSeen] = useState(0);
  // A link main could not open because that paired home is silent: the strip opens it with its own grace, on the view already
  // shown (like choosing Cloud home), so a restarting home opens by itself and a silent one ends on the strip's words.
  // The newest link wins (main drains links in arrival order): a link for another home while one is opening opens that home instead.
  useEffect(() => bridge?.onLinkEvent?.((event) => {
    reload(); setLinkSeen((n) => n + 1);
    if (event.kind === "unreachable" && event.homeId) { setError(""); setOpeningHome(event.homeId); return; }
    if (event.kind !== "open-cloud") setView("cloud");
  }), [bridge, reload]);
  // A window opened after a disconnect also lands on the Connect panel. G12: main names the site, for Manage plan.
  const signedIn = workspace.enabled && workspace.cpSignedIn;
  useEffect(() => {
    if (!bridge || !workspace.enabled) return;
    let alive = true;
    const paired = workspace.paired.length > 0;
    void Promise.resolve().then(() => bridge.connectStatus()).then((status) => {
      if (!alive || !status) return;
      setSite(typeof status.site === "string" ? status.site : undefined);
      if (!paired && status.disconnected) setView("cloud");
    }, () => {});
    if (signedIn && !paired) void Promise.resolve(bridge.listHomes?.()).then(() => { if (alive) setUpdateNeeded(false); }, (failure: unknown) => {
      // Only the update line is shown (a CP 410 use_connect); any other refusal stays silent, as before.
      if (alive) setUpdateNeeded(failure instanceof Error && failure.message === cloudCopy.updateToReconnect);
    });
    else setUpdateNeeded(false);
    return () => { alive = false; };
  }, [bridge, workspace, signedIn, linkSeen]);
  // Connected or disconnected on the panel: read main again; the last home going away leaves the panel where it is.
  const panelChanged = reload;
  useEffect(() => {
    if (!bridge || !openingHome) return;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Timers and this deadline use elapsed time, so changing the system clock cannot prolong startup grace.
    const deadline = performance.now() + RECONNECT_GRACE_MS;
    const finish = (message = "") => {
      stopped = true;
      if (retry !== undefined) clearTimeout(retry);
      clearTimeout(expiry);
      setError(message);
      setOpeningHome(null);
    };
    const unreachableWords = `${cloudCopy.homeUnreachable}. ${cloudCopy.myCloudPointer}`;
    const expiry = setTimeout(() => finish(unreachableWords), RECONNECT_GRACE_MS);
    const attempt = async () => {
      try {
        const result = await bridge.open(openingHome, true);
        if (stopped) return;
        if (result.opened) {
          finish();
          // E1: the Cloud window cannot sign an engine in (the terminal runs here). Once the home opened, show this
          // computer's sign-in rows beside it when the home says an engine it has is signed out.
          const opened = openingHome;
          void Promise.resolve(bridge.listEngines?.(opened)).then(
            (engines) => { if (Array.isArray(engines) && engines.some((entry) => entry.installed && !entry.signedIn)) setView("cloud"); },
            () => {},
          );
          return;
        }
        if (performance.now() >= deadline) { finish(unreachableWords); return; }
        retry = setTimeout(() => void attempt(), REATTACH_POLL_MS);
      } catch (cause) {
        if (!stopped) finish(cause instanceof Error && cause.message ? cause.message : "Something went wrong. Try again.");
      }
    };
    void attempt();
    return () => { stopped = true; clearTimeout(expiry); if (retry !== undefined) clearTimeout(retry); };
  }, [bridge, openingHome]);
  // G2: Cloud offered is enough. What main says about pairing or a Connect decides what the entry does, not whether it shows.
  const shown = Boolean(bridge) && workspace.enabled;
  const cloudView = shown && view === "cloud";
  useEffect(() => { if (!shown) setView("computer"); }, [shown]);
  const viewChanged = useRef(onViewChange);
  viewChanged.current = onViewChange;
  useEffect(() => { viewChanged.current?.(cloudView); }, [cloudView]);
  useEffect(() => () => viewChanged.current?.(false), []);
  const billing = billingUrl(site);
  const plan = shown && workspace.paired.length > 0 ? billing : null;
  const openPlan = useCallback(() => { if (plan) void openedInBrowser(plan).then((opened) => { if (!opened) setError(cloudCopy.billingNotOpened); }); }, [plan]);
  useEffect(() => { onManagePlan?.(plan && homeSlot ? openPlan : null); }, [homeSlot, onManagePlan, openPlan, plan]);
  // Moving between the sidebar and the strip draws the switch anew: the pressed half gets the focus it had.
  const switchFocused = useRef(false);
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (switchFocused.current) strip.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus(); }, [homeSlot]);
  const place = (row: ReactNode) => (homeSlot ? createPortal(row, homeSlot) : row);
  if (!bridge || !shown) return place(<WindowTopInset macInset={macInset} />);

  const chooseCloud = () => {
    const action = cloudChoiceAction(workspace);
    if (action.kind === "pair") { setView("cloud"); return; }
    if (openingHome) return;
    setError("");
    setOpeningHome(action.homeId);
  };
  const cloudHomeView = cloudView ? (
    <section aria-label={cloudCopy.switchCloudHome} data-cloud-home-view="" className="order-last flex min-h-0 flex-1 justify-center overflow-auto p-6">
      {/* my-auto: centred on the page when there is room, top-aligned and scrollable when there is not. */}
      <div className="my-auto w-full max-w-md">
        <Suspense fallback={null}><ConnectHome bridge={bridge} paired={workspace.paired} onChanged={panelChanged} onCancelled={reload} signInRequest={signInRequest} onSignInRequestHandled={() => setSignInRequest(null)} /></Suspense>
      </div>
    </section>
  ) : null;
  return (
    <>
      {place(<div ref={strip} className="flex shrink-0 flex-col" onFocus={() => { switchFocused.current = true; }} onBlur={() => { switchFocused.current = false; }}>
        <WorkspaceSwitchView view={cloudView ? "cloud" : "computer"} onComputer={() => setView("computer")} onCloud={chooseCloud} macInset={macInset} inSidebar={Boolean(homeSlot)}
          onManagePlan={plan && !homeSlot ? openPlan : undefined} />
        {openingHome ? <div className="px-3 pb-2"><CloudReconnectingBannerView /></div> : null}
        {error ? <p role="alert" className="px-3 pb-2 text-[13px] text-danger">{error}</p> : null}
        {updateNeeded ? <p role="alert" className="px-3 pb-2 text-[13px] text-danger">{cloudCopy.updateToReconnect}</p> : null}
      </div>)}
      {/* The Cloud home view takes the app's place; the app stays mounted under it. */}
      {cloudHomeView && cloudSlot ? createPortal(cloudHomeView, cloudSlot) : cloudHomeView}
    </>
  );
}
