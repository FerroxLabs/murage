// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Globe, Image, KeyRound, Mic, Plug } from "lucide-react";
import { api, useStore, type Bot, type InstanceInfo } from "@/state/store";
import { ChatComposer, FOCUS_COMPOSER_EVENT } from "@/lib/composer-focus";
import { changeCalendarApproval, setComposerDraftText, waitingDraftPost, type CalendarApproval } from "@/lib/drafts";
import { endConnection, provenStart, resumeStartConnect, startConnect, stillWaiting, type Invitation } from "@/lib/start-connect";
import { confirmedConnectLabel, connectApp, connectAppStatusForLabel, firstFreeConnectLabel, readConnectAppStatus, type ConnectAppStatus } from "@/lib/connect-app";
import { isCloudHome } from "@/lib/cloud-workspace";
import { canSignInHere, cloudChatSignedIn, fluxConfigured } from "@/lib/cloud-signin-status";
import { useDesktopSurface } from "@/lib/use-surface";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { cancelFluxSignin, fluxSigninBridge, signInForJob } from "@/lib/flux-signin";
import { fluxAtOpen, fluxBridge, proveFluxKey, readFluxStatus, saveAndProveFluxKey } from "@/lib/flux-key-paste";
import type { PressedStart } from "@/state/send-delivery";
import { pickerModels, type PickerSelection } from "@/lib/provider-model-picker";
import { t } from "@/lib/i18n";
import { EngineSetup } from "./EngineSetup";
import { EngineSignInButton, primary as button, secondaryButton } from "./EngineSignInButton";
import { BrowserSignInDialog, browserSignInHere, offerShownHere, runOfferSignIn, type BrowserSignInTarget } from "./cloud/BotSignInOffer";
import { ModelsSettings } from "./ModelsSettings";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { ProviderMark } from "./ProviderIcons";
import { fuigoTapRequest } from "./engine/UseFuigoInstead";
import { openOutside } from "./FirstRunChrome";
import { openExternalPage } from "@/lib/open-external";
import { useAction } from "@/lib/use-action";
import gemini from "@/assets/brand/logo-gemini.svg";
import googleCalendar from "@/assets/brand/google-calendar.png";
import outlook from "@/assets/brand/outlook.svg";
import FluxWordmark from "./FluxWordmark";

const plans = { ChatGPT: "codex", Claude: "claudeAgent", Gemini: "geminiAgent", Grok: "grokAgent" };
const setupGuides: Record<string, [string, string]> = {
  codex: ["Codex", "https://github.com/openai/codex"],
  claudeAgent: ["Claude Code", "https://claude.com/claude-code"],
  geminiAgent: ["Gemini CLI", "https://geminicli.com/docs/get-started/"],
  grokAgent: ["Grok Build", "https://x.ai/cli"],
};
const calendars = ["googlecalendar", "outlook"] as const;
type Calendar = CalendarApproval["slug"];
/** One press of one way. Only the current ticket may send, and every step, failure or cancel replaces it.
 *  `from` is where the way pressed last begins, for Try again. `pressed` goes with the job: the server compares it and decides. */
type Ticket = { job: Invitation; way: PickerSelection | "flux"; from?: Step; pressed?: PressedStart };
type Step = "check" | "flux" | "manual" | "paid" | "engine" | "other" | "calendar" | "approve" | "browser" | "later" | "failed";
const primary = button + " min-h-11 text-sm px-4";
const secondary = secondaryButton + " min-h-11 text-sm px-3";
const quiet = "min-h-11 px-2 text-sm text-ink-secondary hover:text-ink hover:underline focus-visible:outline focus-visible:outline-focus";

async function calendarStatus() {
  const panel = await api("/api/connectors?services=googlecalendar,outlook");
  if (panel?.configured !== true || panel.fluxConfigured !== true || panel.broker !== "flux") throw new Error();
  const status = await Promise.all(calendars.map(slug => readConnectAppStatus(slug, async () => panel)));
  if (!status[0] || !status[1]) throw new Error();
  return { googlecalendar: status[0], outlook: status[1] };
}

function FluxPitch() {
  return <>
    <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink-secondary">
      {t("jobConnect.fxHd")} <FluxWordmark height={20} />
    </div>
    <h3 className="mt-3 mb-1.5 text-[19px] font-semibold leading-[26px]">{t("jobConnect.fxT")}</h3>
    <p>{t("jobConnect.fxB")}</p>
    <ul className="my-3 grid gap-2 font-medium">
      {([Globe, Plug, Image, Mic] as const).map((Icon, index) => <li key={index} className="flex items-center gap-2.5">
        <Icon size={18} aria-hidden className="shrink-0 text-accent-text" />
        {t((["jobConnect.fxL1","jobConnect.fxL2","jobConnect.fxL3","jobConnect.fxL4"] as const)[index])}
      </li>)}
    </ul>
    <strong>{t("jobConnect.fxOne")}</strong>
    <p className="mt-2 text-[13px] leading-5 text-ink-secondary">{t("jobConnect.fxKeep")}</p>
  </>;
}

export default function StartConnectCard({ bot, job, reveal }: { bot: Bot; job: Invitation; reveal(): void }) {
  const composer = useContext(ChatComposer);
  const { state, dispatch, refreshAfterKey, refreshInstances } = useStore();
  const desktop = useDesktopSurface(), cloud = isCloudHome();
  const calendar = job.reason === "calendar";
  const [step, setStep] = useState<Step>("check");
  const [error, setError] = useState("");
  const [driver, setDriver] = useState("");
  const [browser, setBrowser] = useState<BrowserSignInTarget>();
  const [picked, setPicked] = useState<{driverKind:string; name:string; status:string}>();
  const [connectedHere, setConnectedHere] = useState(false);
  const [accounts, setAccounts] = useState<Record<Calendar, ConnectAppStatus>>();
  const [busy, setBusy] = useState(false);
  /** The list of AIs on this computer did not answer. It is read again until it does. */
  const [unread, setUnread] = useState(false);
  /** A Flux Router key was saved before the press: connecting it is no sign-in, so the job waits for Send. */
  const [keyWaits, setKeyWaits] = useState(() => fluxConfigured(state.config));
  const [stood, setStood] = useState<PressedStart>();
  const guidePage = useAction((url: string) => openExternalPage(url, ""), {success:null});
  const card = useRef<HTMLDivElement>(null);
  const ticket = useRef<Ticket>({job, way:bot.modelSelection});
  const stands = useRef<Promise<PressedStart>>(undefined);
  const launch = useRef<string>(undefined);
  const fluxSeen = useRef(() => readFluxStatus(api));
  const planId = useId();
  const selected = state.instances.find(row => row.instanceId === bot.modelSelection.instanceId);
  const candidates = state.instances.filter(row => row.driverKind === driver && row.enabled !== false);
  const instance = selected?.driverKind === driver || picked?.driverKind === driver
    ? candidates.find(row => row.instanceId === bot.modelSelection.instanceId)
    : candidates.length === 1 ? candidates[0] : undefined;
  const ownAI = !!bot.modelSelection.connectionId || (picked?.status === "ready" && picked.driverKind !== "fuigoAgent");
  const rendered = ticket.current;
  const live = (attempt: Ticket) => ticket.current === attempt && stillWaiting(attempt.job);
  const move = (next: Step, way: Ticket["way"] = bot.modelSelection, pressed?: PressedStart): Ticket => {
    const begins = next === "flux" || next === "manual" || next === "engine" || next === "other";
    ticket.current = {job, way, pressed, from: begins ? next : next === "calendar" ? undefined : ticket.current.from};
    if (next === "flux" || next === "manual" || next === "failed") {
      const mine = ticket.current;
      fluxSeen.current = fluxAtOpen(api);
      void fluxSeen.current().then(status => { if (ticket.current === mine) setKeyWaits(status.configured); }, () => { /* the press reads it again and shows the failure */ });
    }
    guidePage.dismiss();
    setError("");
    setBusy(false);
    setBrowser(undefined);
    setStep(next);
    return ticket.current;
  };
  const readEngines = () => refreshInstances().then(() => setUnread(false), () => setUnread(true));
  const failed = () => { move("failed"); setError(t("jobConnect.failed")); };
  const leave = () => {
    if (step === "browser") void cancelFluxSignin(fluxSigninBridge());
    if (job.approval) {
      void changeCalendarApproval(job.id, job.text, job.approval);
      job.approval = undefined;
    }
    if (!job.text) return endConnection(job);
    job.parked = true;
    move("later");
    window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { botId: bot.id } }));
  };
  // A server restart can leave the renderer and even a browser approval alive.
  const sameLaunch = async (attempt: Ticket) => {
    const current = await api("/api/health").catch(() => null);
    if (!live(attempt)) return false;
    if (!current) { failed(); return false; }
    if (launch.current && current.launch === launch.current) return true;
    leave();
    return false;
  };
  const send = (attempt: Ticket) => {
    if (!live(attempt)) return;
    if (job.text && (!job.stamp || !composer?.send.current)) return leave();
    endConnection(job);
    // A recorded press restores its own card from the draft, even if this window never closed.
    if (job.text) composer!.send.current!(job.stamp, attempt.pressed, () => {
      // The first sign-in can fail to prove a plan. Its live card still offers the ordinary manual Send.
      if (!waitingDraftPost(job.id) || (!job.recovery && !calendar && !provenStart(attempt.pressed))) {
        startConnect(job, calendar ? "calendar" : "ready", undefined, true);
      }
    });
  };
  /** The account behind a way at this moment, as the server names it. */
  const routeOf = (selection?: PickerSelection): Promise<PressedStart> => api(`/api/bots/${bot.id}/start-route?${new URLSearchParams({threadId:job.threadId,
    ...(selection ? {instanceId:selection.instanceId, model:selection.model, ...(selection.connectionId ? {connectionId:selection.connectionId} : {})} : {})})}`);
  const useModel = async (selection: PickerSelection, way: string, press = rendered) => {
    if (!live(press)) return;
    const attempt = move("check", selection);
    if (!await sameLaunch(attempt)) return;
    const route = await routeOf(selection).catch(() => null);
    if (!live(attempt)) return;
    if (!route) return failed();
    attempt.pressed = {way, account:route.account};
    const saved = () => {
      if (!live(attempt)) return;
      if (calendar) startConnect(job, "calendar", attempt.pressed);
      else send(attempt);
    };
    if (selection === bot.modelSelection) return saved();
    dispatch({ type:"setModel", botId:job.botId, threadId:job.threadId, selection, saved, refused: () => { if (live(attempt)) failed(); } });
  };
  /** The key is saved. The list of AIs that can use it may still be on its way here, so it is asked for before the card calls it a failure. */
  const useConnection = async (press: Ticket, connection: PublicProviderConnection) => {
    const modelIn = (rows: InstanceInfo[]) => rows.filter(row => row.enabled !== false && row.snapshot.state === "available")
      .flatMap(row => pickerModels(row, [connection])).find(row => row.selection.connectionId === connection.id);
    const option = modelIn(state.instances)
      ?? modelIn(await api("/api/instances").then((answer: {instances:InstanceInfo[]}) => answer.instances, () => []));
    if (!live(press)) return;
    if (option) void useModel(option.selection, "other", press); else failed();
  };
  const engineModel = (row: InstanceInfo) => row.models.default || row.models.options[0]?.id;
  const engineSelection = (row: InstanceInfo): PickerSelection => row.instanceId === bot.modelSelection.instanceId && !bot.modelSelection.connectionId
    ? bot.modelSelection : {instanceId:row.instanceId, model:engineModel(row) ?? ""};
  const useEngine = (row: InstanceInfo) => engineModel(row) ? useModel(engineSelection(row), driver) : failed();

  const finish = async (attempt: Ticket): Promise<void> => {
    if (!live(attempt)) return;
    let engine = selected?.driverKind;
    if (calendar || (cloud && !engine)) {
      const { engines } = await api("/api/setup?engines=1");
      if (!live(attempt)) return;
      engine = engines.find((row:{id:string}) => row.id === bot.modelSelection.instanceId)?.driverKind ?? engine;
      if (!engine && cloud) return failed();
    }
    if (cloud && !bot.modelSelection.connectionId && engine && canSignInHere(engine)) {
      const { bots } = await api("/api/cloud/engine-signins");
      if (!live(attempt)) return;
      if (!cloudChatSignedIn(bots, bot.id, engine)) {
        setDriver(engine);
        move("engine");
        return;
      }
    }
    if (await sameLaunch(attempt)) send(attempt);
  };
  /** `flux`: the Flux Router connection of the press. It is not read again for this job. `own`: the person's own Send, held to that connection alone once the calendar is there. */
  const checkCalendar = async (attempt: Ticket, flux: string, own = false) => {
    const status = await calendarStatus();
    const chat = attempt.pressed?.way ? attempt.pressed : await stands.current;
    if (!live(attempt)) return;
    const there = calendars.some(slug => status[slug].connected);
    attempt.pressed = own && there ? {flux, own:true} : {...chat, flux};
    if (there) return finish(attempt);
    setAccounts(status);
    move("calendar", bot.modelSelection, attempt.pressed);
  };
  const check = async () => {
    const attempt = move("check", bot.modelSelection, job.pressed);
    // A calendar takes its time: what the chat runs on is what it ran on at this press.
    if (calendar && !job.pressed) (stands.current = routeOf()).then(setStood, () => { /* a failed answer is shown where it is awaited */ });
    try {
      const health = await api("/api/health");
      if (!live(attempt)) return;
      launch.current = health.launch;
      if (job.reason === "paid") { move("paid"); void readEngines(); return; }
      if (job.reason === "ready" || (cloud && !calendar)) return await finish(attempt);
      const readEngine = async () => {
        const { engines } = await api("/api/setup?engines=1");
        return engines.find((row:{id:string}) => row.id === bot.modelSelection.instanceId);
      };
      let engine = await readEngine();
      // The server bounds each read and joins the same probe until it answers.
      while (live(attempt) && engine?.status === "pending" && engine.installed === null) engine = await readEngine();
      if (!live(attempt)) return;
      setPicked(engine);
      if (!calendar && engine?.status === "ready" && engine.driverKind !== "fuigoAgent") return await finish(attempt);
      if (!calendar && (engine?.status === "signed-out" || engine?.status === "pending") && engine.driverKind !== "fuigoAgent") {
        setDriver(engine.driverKind);
        void readEngines();
        return move("engine");
      }
      const status = await readFluxStatus(api);
      if (!live(attempt)) return;
      if (!status.configured) return desktop === true ? move("flux") : failed();
      const proof = await proveFluxKey(api);
      if (!live(attempt)) return;
      if (proof === "rejected") { move("manual"); setError(t("jobConnect.rejected")); return; }
      if (proof !== "proved") return failed();
      if (calendar) return await checkCalendar(attempt, status.revision, job.own);
      attempt.pressed = {way:"flux", account:status.revision};
      await finish(attempt);
    } catch { if (live(attempt)) failed(); }
  };
  /** `again`: Try again, after this way failed. It never settles for the key that is saved. */
  const connectFlux = async (key?: string, again = false) => {
    if (busy) return;
    const bridge = fluxSigninBridge();
    if (desktop !== true) return failed();
    if (key === undefined && (!bridge || !fluxDesktopSigninEnabled(state.config))) return move("manual");
    const seen = fluxSeen.current;
    const attempt = move("browser", calendar && ownAI ? bot.modelSelection : "flux", job.pressed);
    // The press chose who pays, so the chat changes to Flux Router for it.
    const chooseFlux = async () => {
      if (attempt.way === "flux" && bot.modelSelection.instanceId && (selected?.driverKind !== "fuigoAgent" || bot.modelSelection.connectionId)) {
        await api(...fuigoTapRequest(bot, true));
      }
      return live(attempt);
    };
    setBusy(true);
    if (again || key !== undefined) setKeyWaits(false);
    try {
      const status = await seen();
      if (!live(attempt)) return;
      let revision: string | undefined;
      if (key !== undefined) {
        const proof = await saveAndProveFluxKey(key, {
          desktop, bridge:fluxBridge(), request:api, status, refresh:refreshAfterKey,
          onStored:saved => { revision = saved.revision; },
        });
        if (!live(attempt)) return;
        if (proof === "rejected") { move("manual"); setError(t("jobConnect.rejected")); return; }
        if (proof !== "proved") return failed();
      } else if (status.configured && !again) {
        // Nobody signed in for this job, so the saved connection waits for Send.
        if (await chooseFlux()) leave();
        return;
      } else {
        const result = await signInForJob(bridge!, api, refreshAfterKey, status.revision);
        if (!live(attempt)) return;
        if (!result.ok && result.code === "cancelled") return leave();
        if (!result.ok && result.code === "key-refused") { move("manual"); setError(t("jobConnect.rejected")); return; }
        if (!result.ok || result.proof !== "proved") return failed();
        revision = result.revision;
      }
      if (!await sameLaunch(attempt)) return;
      if (!revision) return leave();
      if (!await chooseFlux()) return;
      if (attempt.way === "flux") attempt.pressed = {way:"flux", account:revision};
      if (!calendar) return send(attempt);
      setConnectedHere(attempt.way !== "flux");
      attempt.pressed ??= await stands.current;
      // Flux Router is connected: a calendar reading that fails is no reason to sign in to it again.
      await checkCalendar(attempt, revision).catch(() => { if (live(attempt)) leave(); });
    } catch { if (live(attempt)) failed(); }
  };
  const resend = () => resumeStartConnect(job, job.reason === "paid" && job.text ? "no-ai" : job.reason);
  const retry = () => {
    const from = ticket.current.from;
    if (!from) return resend();
    if (from === "flux") void connectFlux(undefined, true);
    else move(from);
  };

  const signInCloud = async () => {
    const started = await runOfferSignIn(bot.id, driver, {
      setBusy, setError, openBrowser: () => setBrowser({bot:{id:bot.id,name:bot.name},engine:driver,label:name}),
    });
    // The paired window confirms only that a panel opened. It cannot authorize a send.
    if (started && !browserSignInHere(driver) && live(rendered)) leave();
  };

  const watchApproval = (approval: CalendarApproval) => {
    const attempt = move("approve", bot.modelSelection, ticket.current.pressed);
    const poll = async () => {
      if (!live(attempt)) return;
      try {
        if (approval.until <= Date.now()) return leave();
        const status = await calendarStatus();
        const mine = connectAppStatusForLabel(status[approval.slug], approval.alias);
        if (!live(attempt)) return;
        if (!mine.pending) {
          if (!mine.connected) return leave();
          if (!await changeCalendarApproval(job.id, job.text, approval)) return leave();
          job.approval = undefined;
          await finish(attempt);
          return;
        }
      } catch {
        // An unanswered reading is still waiting for the same approval. After it there is nothing left to wait for.
        if (live(attempt) && !job.approval) return leave();
      }
      if (live(attempt)) setTimeout(poll, 2000);
    };
    void poll();
  };
  const authorize = async (slug: Calendar) => {
    if (busy || !accounts || !job.stamp || desktop !== true) return;
    const alias = confirmedConnectLabel(firstFreeConnectLabel(accounts[slug].accounts));
    if (!alias) return failed();
    const pressed = ticket.current.pressed, attempt = move("calendar", bot.modelSelection, pressed);
    setBusy(true);
    try {
      const approval = {slug, alias, withoutApp:job.withoutApp, revision:pressed!.flux!, stamp:job.stamp, until:Date.now()+10*60_000};
      await connectApp(slug, {desktop, alias, request:api, flux:approval.revision, attempts:0, openExternal:async url => {
        if (!live(attempt)) return;
        if (!await changeCalendarApproval(job.id, job.text, undefined, approval)) throw new Error();
        if (!live(attempt)) { await changeCalendarApproval(job.id, job.text, approval); return; }
        job.approval = approval;
        await openOutside(url);
      }});
      if (live(attempt)) watchApproval(approval);
    } catch {
      if (live(attempt)) leave();
    }
  };
  const without = () => {
    if (!job.withoutApp || !stillWaiting(job)) return leave();
    endConnection(job);
    if (setComposerDraftText(job.id, job.withoutApp)) {
      startConnect({botId:bot.id, threadId:bot.threadId,text:job.withoutApp}, ownAI || accounts ? "ready" : "no-ai");
    }
  };

  useEffect(() => {
    if (job.parked) move("later");
    else void check();
    return () => { ticket.current = {job, way:bot.modelSelection}; };
  }, [job]);
  useLayoutEffect(() => {
    if (step === "check" || step === "later") return;
    reveal();
    card.current?.querySelector<HTMLElement>("button:not(:disabled),input:not(:disabled)")?.focus({preventScroll:true});
  }, [step]);
  useEffect(() => {
    const installing = step === "engine" && !cloud && instance?.snapshot.state !== "available";
    if (!installing && !(unread && (step === "engine" || step === "paid"))) return;
    const timer = setInterval(() => void readEngines(), 4000);
    return () => clearInterval(timer);
  }, [step, cloud, unread, instance?.instanceId, instance?.snapshot.state]);
  useLayoutEffect(() => {
    const way = ticket.current.way;
    if (step === "later" || (way === "flux" ? selected?.driverKind === "fuigoAgent" && !bot.modelSelection.connectionId
      : way.instanceId === bot.modelSelection.instanceId && way.connectionId === bot.modelSelection.connectionId)) return;
    leave();
  }, [bot.modelSelection.instanceId, bot.modelSelection.connectionId]);

  if (step === "later") return job.text ? <div data-start-connect="later" className="flex items-center gap-3">
    <p role="status">{t("jobConnect.jobWaits")}</p>
    <button type="button" className={primary} onClick={resend}>{t("trayPanel.send")}</button>
  </div> : null;
  const waiting = step === "browser" || step === "approve";
  const name = Object.keys(plans).find(label => plans[label as keyof typeof plans] === driver) ?? instance?.displayName ?? driver;
  const guide = setupGuides[driver];
  const goFlux = () => void connectFlux();
  const appGate = calendar && ownAI;
  /** Whether the job starts by itself from a step. Everywhere else it waits for Send, and the card says that instead. */
  const goes = (at?: Step): boolean => {
    const chat = !appGate || provenStart(job.pressed ?? stood);
    if (at === "flux" || at === "browser") return !keyWaits && chat;
    if (at === "manual") return chat;
    // A model behind another provider ("vendor::model") never runs on the plan just signed in to.
    if (at === "engine") return (driver === "codex" || driver === "claudeAgent") && !(instance && engineSelection(instance).model.includes("::"))
      && (cloud ? browserSignInHere(driver) : !instance?.snapshot.authenticated || !!instance.snapshot.authUnverified);
    if (at === "calendar" || at === "approve") return provenStart(rendered.pressed);
    // Try again signs in to Flux Router anew, whatever key is saved.
    if (at === "failed") return rendered.from === "flux" ? chat : !!rendered.from && goes(rendered.from);
    return at === "other";
  };
  const engineName = Object.keys(plans).find(label => plans[label as keyof typeof plans] === picked?.driverKind) ?? picked?.name ?? selected?.displayName ?? bot.modelSelection.instanceId;
  return <div ref={card} data-row={step === "paid" ? "start-connect-plans" : undefined} data-start-connect={step} role="group" aria-label="Ember"
    onKeyDown={event => { if (event.key === "Escape" && waiting) leave(); }}
    className="my-3 w-full max-w-[560px] break-words rounded-2xl border border-accent/30 bg-card p-4 text-[15px] leading-[23px] text-ink shadow-sm sm:p-[18px]">
    {step === "check" && <p role="status">{t("jobConnect.check")}</p>}
    {step === "flux" && <>
      {appGate ? <>
        <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink-secondary">{t("jobConnect.fxHd")} <FluxWordmark height={20} /></div>
        <h3 className="my-2 text-[19px] font-semibold leading-[26px]">{t("jobConnect.calAsk")}</h3>
        <p>{t("jobConnect.appB",{a:engineName})}</p>
      </> : <FluxPitch />}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={primary} onClick={goFlux}>{t(appGate ? "jobConnect.calGo" : "jobConnect.fxGo")}</button>
        {!appGate && <button type="button" className={secondary} onClick={() => move("paid")}>{t("jobConnect.ownAcct")}</button>}
      </div>
      <button type="button" className={quiet} onClick={appGate ? without : leave}>{t(appGate ? "jobConnect.notNowO" : "jobConnect.notNow")}</button>
    </>}
    {step === "paid" && <>
      <p>{t("jobConnect.payQ")}</p>
      <div className="@container mt-3">
        <div className="grid grid-cols-1 gap-2.5 @min-[460px]:grid-cols-2">
          {[...Object.entries(plans), [t("jobConnect.payOther"), "other"] as const].map(([label, kind]) => (
            <div key={kind} className="relative flex items-center gap-2.5 rounded-xl border border-hairline bg-control p-2.5 hover:border-accent hover:bg-raised-hover focus-within:outline-2 focus-within:outline-focus active:bg-inset">
              <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-lg border border-hairline bg-card">
                {kind === "other" ? <KeyRound size={22} /> : kind === "geminiAgent" ? <img src={gemini} width={24} height={24} alt="" /> : <ProviderMark driverKind={kind} size={24} />}
              </span>
              <div className="min-w-0">
                <button type="button" aria-describedby={planId + kind}
                  className="font-bold text-ink focus-visible:outline-none! after:absolute after:inset-0 after:rounded-xl"
                  onClick={() => { if (kind === "other") move("other"); else { setDriver(kind); move("engine"); } }}>{label}</button>
                <p id={planId + kind} className="text-xs leading-5 text-ink-secondary">
                  {kind === "other" ? t("jobConnect.keyField") : kind === "codex" || kind === "claudeAgent" ? t("jobConnect.plan",{a:label}) : t("jobConnect.manualStep")}
                </p>
              </div>
            </div>
          ))}
          <button type="button" className={secondary + " rounded-xl active:bg-inset"} onClick={leave}>
            <ArrowLeft size={18} aria-hidden />{t("jobConnect.payBack")}
          </button>
        </div>
      </div>
    </>}
    {step === "engine" && <>
      {name === "ChatGPT" && <p>{t("jobConnect.codex")}</p>}
      {cloud && offerShownHere(driver) ? <button className={primary} type="button" disabled={busy} onClick={() => void signInCloud()}>{t("engineSignIn.button",{name})}</button> :
      !cloud && instance ? instance.snapshot.state === "available" ? <>
        {instance.snapshot.authenticated && !instance.snapshot.authUnverified
          ? <button type="button" className={primary} onClick={() => void useEngine(instance)}>{t(job.text ? "trayPanel.send" : "jobConnect.connect")}</button>
          : <p>{t("jobConnect.needSign",{a:name})}</p>}
        <EngineSignInButton instanceId={instance.instanceId} name={name} command={instance.install?.signInCommand}
          onDone={() => { if (live(rendered)) leave(); }} onSignedIn={async () => { await useEngine(instance); return undefined; }} />
      </> : <>
        {!instance.install?.native && <p>{t("jobConnect.install",{a:instance.displayName})}</p>}
        <EngineSetup instance={instance} intent="cloud" authRequired />
      </> : !cloud && guide ? <>
        <p className="my-2">{t("jobConnect.install",{a:guide[0]})}</p>
        <button type="button" className={primary} disabled={guidePage.pending} onClick={() => void guidePage.run(guide[1])}>{t("jobConnect.payGuideT",{a:guide[0]})}</button>
        {guidePage.error && <p role="alert" className="mt-2 text-danger">{t("modelSignIn.error.browser")}</p>}
      </> : <p role="alert">{t("jobConnect.failed")}</p>}
      {browser && <BrowserSignInDialog target={browser} onClose={leave} onDone={() => {
        if (!live(rendered)) return;
        setBrowser(undefined);
        void api("/api/cloud/engine-signins").then(({bots}) => {
          if (!live(rendered)) return;
          if (!instance || !cloudChatSignedIn(bots, bot.id, driver)) return failed();
          return useEngine(instance);
        }).catch(() => { if (live(rendered)) failed(); });
      }} />}
      {!cloud && <button className={quiet} type="button" onClick={() => move("flux")}>{t("jobConnect.fluxInstead")}</button>}
    </>}
    {step === "other" && <>
      <p>{t("jobConnect.payStepO")}</p>
      <ModelsSettings onAdd={() => { const press = move("other"); return connection => void useConnection(press, connection); }}/>
    </>}
    {step === "manual" && <form onSubmit={event => {
      event.preventDefault();
      const input = event.currentTarget.elements.namedItem("flux") as HTMLInputElement;
      const key = input.value; input.value = "";
      void connectFlux(key);
    }}>
      <label>{t("jobConnect.payKey")}<input type="password" autoComplete="off" name="flux" required className="my-2 block w-full rounded-lg bg-inset p-2" /></label>
      <button type="submit" className={primary}>{t("jobConnect.connect")}</button>
    </form>}
    {step === "calendar" && accounts && <>
      <p>{t(connectedHere ? "jobConnect.calPick" : "jobConnect.calAsk")}</p><p>{t("jobConnect.calWhy")}</p>
      <div className="mt-3 flex flex-wrap gap-2">{calendars.map(slug => <button type="button" key={slug} className={secondary} disabled={busy || desktop !== true}
        aria-description={t("jobConnect.account")+" "+firstFreeConnectLabel(accounts[slug].accounts)} onClick={() => void authorize(slug)}>
        <img src={slug === "outlook" ? outlook : googleCalendar} width={22} height={22} alt="" />
        {slug === "outlook" ? "Outlook" : t("jobConnect.calG")}
      </button>)}</div>
      <button type="button" className={quiet} onClick={without}>{t("jobConnect.notNowO")}</button>
    </>}
    {waiting && <><p role="status">{t(step === "browser" ? "jobConnect.inBrowser" : "jobConnect.approve")}</p>
      <button type="button" className={quiet} onClick={leave}>{t("jobConnect.cancel")}</button></>}
    {error ? <p role="alert" className="text-danger">{error}</p>
      : unread && (step === "engine" || step === "paid") && <p role="alert" className="text-danger">{t("jobConnect.failed")}</p>}
    {step === "failed" && <>
      <button type="button" className={secondary} onClick={retry}>{t(rendered.from || !job.text ? "connectedApps.flux.retry" : "trayPanel.send")}</button>
      {desktop === true && <button type="button" className={quiet} onClick={() => move("manual")}>{t("jobConnect.manual")}</button>}
      <button type="button" className={quiet} onClick={calendar ? without : leave}>{t(calendar ? "jobConnect.notNowO" : "jobConnect.notNow")}</button>
    </>}
    {(step === "other" || step === "engine" || step === "manual") &&
      <button type="button" className={quiet} onClick={() => move(step === "manual" ? "flux" : "paid")}>{t("jobConnect.payBack")}</button>}
    {job.text && step !== "check" && <p className="mt-1 flex items-start gap-1.5 text-[13px] leading-5 text-ink-secondary"><Check aria-hidden className="mt-0.5 shrink-0" size={15}/>{t(goes(step) ? "jobConnect.jobKept" : "jobConnect.jobWaits")}</p>}
  </div>;
}
