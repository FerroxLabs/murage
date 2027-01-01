// SPDX-License-Identifier: AGPL-3.0-or-later
import { FluxMark } from "./ProviderIcons";
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { raiseTransientError } from "@/state/chat-error";
import { isCloudHome } from "@/lib/cloud-workspace";
import { canSignInHere, fluxConfigured, fluxReadyOf, LAUNCH_HIDDEN_ENGINES } from "@/lib/cloud-signin-status";
import { currentLocalEngineLogin } from "@/lib/engine-signin-surface";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { fluxBridge, readFluxStatus, saveAndProveFluxKey } from "@/lib/flux-key-paste";
import { FluxRouterConnection } from "./FluxRouterConnection";
import { fluxSigninBridge, signInAndProveFlux, unsavedFluxKey } from "@/lib/flux-signin";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/i18n";
import { EngineSignInButton, primary } from "./EngineSignInButton";
import { BrowserSignInDialog, offerShownHere, runOfferSignIn, type BrowserSignInTarget } from "./cloud/BotSignInOffer";
import { usableFuigo } from "./engine/UseFuigoInstead";
import type { SignedOutEngineRow } from "@/lib/signed-out-engines";
import type { FuigoWall } from "./engine/SignInWall";

const ModelsSettings = lazy(() => import("./ModelsSettings").then(module => ({ default: module.ModelsSettings })));

type Home = { codexPlan?: boolean; claudeAgent?: boolean; bots?: { id: string; engine: string; signedIn: boolean; signedInEngines?: string[] }[] };
const secondary = "min-h-11 rounded-lg border border-hairline/50 bg-control px-3 py-2 font-medium text-ink hover:bg-raised-hover focus-visible:ring-2 focus-visible:ring-accent";

export function useEngineHome(enabled: boolean, id: string, users?: SignedOutEngineRow["usedBy"]) {
  const [home, setHome] = useState<Home>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api("/api/cloud/engine-signins").then(result => { if (live) setHome(result); }).catch(() => { /* Not a press. Unanswered, the card offers only what needs no answer from here; every press on it says how it went. */ });
    return () => { live = false; };
  }, [enabled, id, users]);
  return home;
}

export function EngineChoice({ bot, instance, messageId, inbox, onPickFlux, onDone, children }: {
  onPickFlux?: (instanceId: string) => void;
  messageId?: string; inbox?: { threadId?: string; home?: Home };
  bot: FuigoWall["bot"]; instance: InstanceInfo; onDone?: () => void; children?: ReactNode;
}) {
  const owner = useDesktopSurface();
  const { state, dispatch, refreshInstances } = useStore();
  const cloud = isCloudHome();
  const reading = useEngineHome(cloud && owner === true && !inbox, bot.id);
  const home = inbox?.home ?? reading;
  const [browser, setBrowser] = useState<BrowserSignInTarget>();
  const [openAI, setOpenAI] = useState(false);
  const [paste, setPaste] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blockedGateway, setBlockedGateway] = useState(false);
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState(() => {
    const cause = unsavedFluxKey();
    return typeof cause === "string" ? cause : "";
  });
  const pressing = useRef(false);
  const pastedRevision = useRef<string | undefined>(undefined);
  const credit = useId();
  const kind = instance.driverKind;

  const threadId = inbox ? inbox.threadId : bot.threadId;
  const fuigo = usableFuigo(state.instances);
  // Before desktop connection the catalogue has its Flux rows filtered out.
  const ready = fluxReadyOf(state.config);
  const installed = state.instances.filter(i => i.driverKind === "fuigoAgent" && i.enabled !== false && i.snapshot.state === "available");
  const destination = ready ? fuigo : installed.length === 1 ? installed[0] : undefined;
  useEffect(() => setBlockedGateway(false), [destination]);
  if (!owner) return null;
  const other = destination?.models.otherService;
  const elsewhere = blockedGateway || other === "all" || other?.includes("flux-auto");
  const canInstant = destination && !elsewhere && (ready
    ? destination.models.options.some(model => model.id === "flux-auto") : !cloud && !fluxConfigured(state.config));
  const name = state.bots.find(b => b.id === bot.id)?.name ?? bot.id;
  const offered = !cloud || (home && !LAUNCH_HIDDEN_ENGINES.includes(kind)
    && !(kind === "claudeAgent" && home.claudeAgent === false)
    && state.instances.some(i => i.instanceId === instance.instanceId && i.enabled !== false));
  const plan = offered && instance.snapshot.state === "available" &&
    (cloud ? canSignInHere(kind) && offerShownHere(kind) && !(kind === "codex" && home?.codexPlan === false)
      : instance.install?.signInCommand && currentLocalEngineLogin());
  const key = offered && !cloud && ["claudeAgent", "codex", "grok", "grokAgent", "qwenAgent", "hermesAgent", "openai-compat", "opencodeGo"].includes(kind);
  const label = kind === "claudeAgent" ? t("engineChoice.claude") : kind === "codex" ? t("engineChoice.chatgpt")
    : kind === "grokAgent" ? t("engineChoice.grok") : t("engineSignIn.button", { name: instance.displayName });
  const target = { bot: { id: bot.id, name }, engine: kind, label: instance.displayName };
  const models = (anchor?: string) => dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor });
  async function instant(rawKey?: string) {
    if (pressing.current) {
      if (rawKey !== undefined) throw new Error(t("common.checkAgain"));
      return;
    }
    pressing.current = true;
    setBusy(true);
    setError("");
    let moving = false;
    try {
      if (rawKey !== undefined) {
        const status = await readFluxStatus(api);
        if (status.configured && status.revision !== pastedRevision.current) throw new Error(t("common.checkAgain"));
        const proof = await saveAndProveFluxKey(rawKey, { status, bridge: fluxBridge(), request: api, onStored: saved => { pastedRevision.current = saved.revision; }, desktop: !!window.muragebox, refresh: refreshInstances });
        if (proof !== "proved") throw new Error(t("engineChoice.failed"));
        setPaste(false);
      } else if (paste) {
        return;
      } else if (!ready) {
        const bridge = fluxSigninBridge();
        if (!bridge || !fluxDesktopSigninEnabled(state.config)) {
          setPaste(true);
          return;
        }
        const result = await signInAndProveFlux({ bridge, request: api, refresh: refreshInstances, answer: async () => {} });
        if (!result.ok && result.code === "unsaved" && typeof result.cause === "string") {
          setUnsaved(result.cause);
          return;
        }
        if (!result.ok || result.proof !== "proved") { setError(t("engineChoice.failed")); return; }
      }
      if (onPickFlux && destination) {
        onPickFlux(destination.instanceId);
        return;
      }
      moving = true;
      const result = await api("/api/bots/" + bot.id + "/use-fuigo", {
        method: "POST", body: JSON.stringify({ threadId, messageId, inboxInstanceId: inbox && instance.instanceId, engineRev: bot.engineRev ?? 0, fluxAuto: true }),
      });
      if (result.notice) raiseTransientError(dispatch, t(result.checkConversation ? "engineChoice.checkMove" : "engineChoice.moved", { name: result.bot.name }));
      onDone?.();
    } catch (cause) {
      const body = (cause as { body?: { code?: string; ownGateway?: boolean } })?.body;
      if (body?.code === "fuigo_unavailable") {
        if (body.ownGateway) { setBlockedGateway(true); return; }
        setError(t("engineChoice.failed") + " " + t("engineChoice.unsent"));
        return;
      }
      if (!moving && rawKey !== undefined) throw new Error(t("engineChoice.failed"));
      setError(t(moving ? "engineChoice.checkChat" : "engineChoice.failed"));
    }
    finally { pressing.current = false; setBusy(false); }
  }
  if (!elsewhere && !canInstant && !paste && !plan && !key && !children) return null;
  return <section data-engine-choices aria-label={instance.displayName} className="my-2 grid min-w-0 gap-2 rounded-xl border border-hairline/50 bg-card p-3 text-left text-[13px] leading-5 text-ink [overflow-wrap:anywhere]">
    <strong>{name} · {instance.displayName}</strong>
    {elsewhere && <p role={blockedGateway ? "alert" : "status"}>{t("engineChoice.gateway")} {messageId && t("engineChoice.unsent")}</p>}
    {canInstant && !paste && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div className="flex min-w-0 grow basis-64 items-center gap-2">
        <FluxMark size={18} className="shrink-0" />
        <button type="button" className={primary + " min-h-11 min-w-0 grow text-balance"} aria-describedby={credit} disabled={busy} onClick={() => void instant()}>{t("engineChoice.instant")}</button>
      </div>
      <p className="grow basis-44 text-[12.5px] text-ink-secondary" id={credit}>{t((inbox && !messageId) || onPickFlux ? "modelPicker.fluxCredit" : "engineChoice.credit")}</p>
    </div>}
    {paste && <FluxRouterConnection configured={false} onSave={instant}
      onTest={() => api("/api/flux-connection/test", { method: "POST" })} onDisconnect={async () => setPaste(false)} />}
    {unsaved && <p role="alert" className="text-danger">{unsaved}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {children}
    {plan && (cloud
      ? <button type="button" className={secondary} disabled={busy} onClick={() => void runOfferSignIn(bot.id, kind, { setBusy, setError, openBrowser: () => setBrowser(target) })}>{label}</button>
      : <EngineSignInButton className="[&>button]:min-h-11 [&>button]:w-full" secondary label={label} instanceId={instance.instanceId} name={instance.displayName} command={instance.install?.signInCommand} onDone={onDone}
          onSignedIn={async (signal, freshLogin, replyProof) => {
            const resume = (freshLogin || (replyProof && freshLogin !== false)) && !inbox ? messageId : undefined;
            try {
              const result = await api("/api/engine-signin-probe", { signal, method: "POST", body: JSON.stringify({ instanceId: instance.instanceId, signedIn: true, replyProof, botId: bot.id, threadId, messageId: resume }) });
              if (messageId && !resume) return { resumed: false, notice: t("sendNotice.refused") };
              return { resumed: result.resumed === true, notice: result.notice ? t("engineChoice.unsent") + " " + t("sendNotice.sendAgainUsed") : undefined };
            } catch { return { resumed: false, notice: t("engineChoice.checkChat") }; }
            finally { void refreshInstances().catch(() => {}); }
          }} />)}
    {key && <button type="button" className={kind === "codex" ? "min-h-11 text-xs text-accent underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-accent" : secondary}
      aria-expanded={kind === "codex" && !cloud ? openAI : undefined} onClick={() => {
        if (kind === "codex") setOpenAI(!openAI);
        else models("models-heading");
      }}>{t("engineChoice.add")}</button>}
    {key && kind === "codex" && openAI && <Suspense fallback={null}><ModelsSettings openAIOnly /></Suspense>}
    {browser && <BrowserSignInDialog target={browser} onClose={() => { setBrowser(undefined); onDone?.(); }} />}
  </section>;
}
