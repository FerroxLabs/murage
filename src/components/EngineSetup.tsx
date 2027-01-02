import { EngineInstallStop } from "./EngineInstallStop";
import { installNeedsNode } from "../../shared/engine-install";
import { orderModels } from "../../shared/model-order";
import { t } from "@/lib/i18n";
// A focused setup card shared by onboarding, the model picker, and runtime
// errors. The command has one inline copy action and one primary next step;
// unusable model lists stay out of the way until the engine is ready.
import { canOpenSetupTerminal, checkAgainMessage } from "@/lib/engine-setup-check";
import { probeInstances } from "@/lib/instances-probe";
import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, ExternalLink, LogIn, TerminalSquare } from "lucide-react";
import { api, useStore, type EngineInstall, type InstanceInfo } from "@/state/store";
import type { ListOrder } from "@/state/hydrate-bodies";
import { cn } from "@/lib/cn";
import { EngineChoice } from "./LazyChatCards";
import type { FuigoWall } from "./engine/SignInWall";
import { Loaded, retryableLazy } from "./LazyBoundary";
import { FluxKeyCard } from "./FluxKeyCard";
import { LOCAL_MODELS_TITLE, OPEN_LOCAL_MODELS_EVENT } from "@/lib/local-models-view";
import { localEngineSupport } from "../../shared/local-models";
import { opensPurchasePages } from "@/lib/native-shell";
import { copyTextOrThrow } from "@/lib/copy-text";
import { EngineSignInButton } from "./EngineSignInButton";
import { isCloudHome } from "@/lib/cloud-workspace";
import { InboxEngineSignIn } from "./cloud/InboxEngineSignIn";
import { setSettingsMode, useSettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { DEEPSEEK_KEY_NOTE, serviceIdentity } from "../../shared/provider-service";
import { isNetworkOnly, routeState } from "@/lib/route-state";
import { EngineRow } from "./EngineRow";
import { routeConnectionFor, useModelsKeyConnections } from "./use-models-key";

export const Management = retryableLazy(() => import("./EngineManagement").then(module => ({ default: module.EngineManagement })));

type Platform = "darwin" | "win32" | "linux";

function hostPlatform(): Platform {
  const platform = window.muragebox?.platform;
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  const userAgent = navigator.userAgent;
  if (userAgent.includes("Mac")) return "darwin";
  if (userAgent.includes("Win")) return "win32";
  return "linux";
}

/** The install command for this machine, or null when the engine has none
 * here (a GUI download, or a POSIX-only installer viewed on Windows). */
export function installCommandFor(install: EngineInstall | undefined): string | null {
  return install?.command?.[install.platform ?? hostPlatform()] ?? null;
}

/** Installed but missing the cloud account session. */
export function needsSignIn(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state === "available" && instance.snapshot.authenticated === false;
}

/** The agent CLI itself is absent. Local-model injection needs the CLI but
 * does not need its cloud account to be signed in. */
export function needsCli(instance: InstanceInfo | undefined): boolean {
  return instance?.snapshot.state !== "available";
}

/** Where a set-up press stands: the card shows one step at a time. */
export type SetupStep = "install" | "signin" | "check";
export function setupStep(instance: InstanceInfo, options: { authRequired?: boolean } = {}): SetupStep {
  if (instance.snapshot.state === "unavailable" && instance.snapshot.authUnverified) return "check";
  if (needsCli(instance)) return "install";
  return needsSignIn(instance) || options.authRequired ? "signin" : "check";
}

type ReplyCheck = { result: "ready" | "signin" | "limit" | "refused"; line?: string };

/** One short real reply decides whether the engine works, even when a local sign-in hint is true. Runs on this press alone. */
function SetUpCheck({ instance, className, onReady, onSigningIn, replyCheckOnly = false }: { onSigningIn?: (open: boolean) => void; instance: InstanceInfo; className?: string; onReady?: () => void; replyCheckOnly?: boolean }) {
  const [phase, setPhase] = useState<"idle" | "checking">("idle");
  const [answer, setAnswer] = useState<ReplyCheck | null>(null);
  const [failed, setFailed] = useState(false);
  const name = instance.displayName;
  const press = async () => {
    if (phase === "checking") return;
    setPhase("checking"); setAnswer(null); setFailed(false);
    try {
      const reply: ReplyCheck = await api("/api/engine-setup-check", { method: "POST", body: JSON.stringify({ instanceId: instance.instanceId }) });
      setAnswer(reply);
      if (reply.result === "ready") onReady?.();
    } catch { setFailed(true); }
    finally { setPhase("idle"); }
  };
  return (
    <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="text-[13px] font-semibold text-ink">{t("engineCheck.title", { name })}</div>
      {answer?.result === "ready" ? (
        <p role="status" className="mt-1 flex items-center gap-1.5 text-[12.5px] text-ink"><Check size={13} className="text-success" />{t("engineCheck.ready", { name })}</p>
      ) : answer?.result === "signin" ? (
        <EngineSignInButton className="mt-3" instanceId={instance.instanceId} name={name} command={instance.install?.signInCommand} onOpen={() => onSigningIn?.(true)} onDone={() => { onSigningIn?.(false); setAnswer(null); }} />
      ) : (
        <>
          <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t(replyCheckOnly ? "engineCheck.replyLine" : "engineCheck.line")}</p>
          <button type="button" disabled={phase === "checking"} onClick={() => void press()}
            className="mt-3 w-full rounded-lg bg-accent px-3 py-2 text-[12.5px] font-semibold text-white hover:brightness-110 disabled:opacity-50">
            {phase === "checking" ? t("engineCheck.checking") : t("engineCheck.press")}
          </button>
        </>
      )}
      {answer?.line && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{answer.line}</p>}
      {failed && <p role="alert" className="mt-2 text-[12px] text-danger">{t("engineCheck.failed", { name })}</p>}
    </div>
  );
}

function CommandRow({ command, actionLabel, instanceId, action, onTerminalOpened }: { command: string; actionLabel: string; instanceId: string; action: "install" | "connect"; onTerminalOpened?: () => void }) {
  const [status, setStatus] = useState<"copied" | "opening" | "opened" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const opening = useRef(false);
  const canOpen = canOpenSetupTerminal(window.muragebox, typeof document === "undefined" ? undefined : document);

  const settle = (next: "copied" | "opened") => {
    setStatus(next);
  };

  const copy = async () => {
    setError(null);
    try {
      await copyTextOrThrow(command);
      settle("copied");
    } catch {
      setError("Could not copy the command. Select it above and copy it manually.");
    }
  };

  const openTerminal = async () => {
    if (opening.current) return;
    opening.current = true;
    setStatus("opening");
    setError(null);
    try {
      const opened = await window.muragebox!.openEngineSetupTerminal!({ instanceId, action });
      if (!opened) throw new Error("Terminal did not open");
      settle("opened");
      onTerminalOpened?.();
    } catch {
      setStatus(null);
      setError(t("setup.openFailed"));
    } finally {
      opening.current = false;
    }
  };

  return (
    <div className="mt-3">
      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-hairline/50 bg-app px-2.5 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary" title={command}>
          {command}
        </code>
        {canOpen && (
          <button
            type="button"
            onClick={() => void copy()}
            disabled={status === "opening"}
            aria-label={t("setup.copyCommand")}
            title={t("setup.copyCommand")}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-control hover:text-ink"
          >
            {status === "copied" ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            {status === "copied" ? t("common.copied") : t("common.copy")}
          </button>
        )}
      </div>

      {canOpen ? (
        <>
          <button
            type="button"
            onClick={() => void openTerminal()}
            disabled={status === "opening"}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-3 py-2 text-[12.5px] font-semibold text-white hover:brightness-110 disabled:opacity-50"
          >
            {status === "opened" ? <Check size={14} /> : <TerminalSquare size={14} />}
            {status === "opening" ? t("setup.openingInstall") : status === "opened" ? t("setup.terminalOpened") : actionLabel}
          </button>
          <p aria-live="polite" className="mt-1.5 text-center text-[11px] text-ink-secondary/70">
            {status === "opened" ? t("setup.installPaste") : t("setup.openHint")}
          </p>
        </>
      ) : (
        <button
          type="button"
          onClick={() => void copy()}
          className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-control px-3 py-2 text-[12.5px] font-semibold text-ink hover:bg-raised-hover"
        >
          {status === "copied" ? <Check size={14} className="text-success" /> : <Copy size={14} />}
          {status === "copied" ? t("setup.commandCopied") : t("setup.copyCommand")}
        </button>
      )}
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    </div>
  );
}

export function EngineSetup({
  choiceBot, messageId, onPickFlux,
  instance,
  className,
  intent = "cloud",
  authRequired = false,
  setUp = false,
  signInSecondary = false,
  commandInAdvanced = false,
  onReady,
  onInstalled,
  onSigningIn,
}: {
  instance: InstanceInfo;
  choiceBot?: FuigoWall["bot"];
  onPickFlux?: (instanceId: string) => void;
  messageId?: string;
  className?: string;
  /** `inject` installs the CLI but deliberately skips cloud sign-in. */
  intent?: "cloud" | "inject";
  /** A flagged native auth failure overrides an older ready snapshot until rechecked. */
  authRequired?: boolean;
  /** A set-up link opened this card: it picks install, sign-in or the one real reply by state. */
  setUp?: boolean;
  /** 1.0.14 F0: "Use Fuigo instead" is the primary action above this card, so the sign-in button is the secondary one. */
  signInSecondary?: boolean;
  /** Settings' "More engines" shows install commands and their prerequisites in Advanced. */
  commandInAdvanced?: boolean;
  onReady?: () => void;
  /** Murage has just installed the engine on a press here. */
  onInstalled?: () => void;
  /** The sign-in window opened or closed. It is drawn in this card, so the page keeps the card until then. */
  onSigningIn?: (open: boolean) => void;
}) {
  const { dispatch } = useStore();
  const settingsMode = useSettingsMode();
  const showCommand = !commandInAdvanced || settingsMode === "advanced";
  const openLocalModels = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
    setTimeout(() => window.dispatchEvent(new Event(OPEN_LOCAL_MODELS_EVENT)), 0);
  };
  const [installing, setInstalling] = useState(false);
  const [installedHere, setInstalledHere] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkMessage, setCheckMessage] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  // The installer can refresh this card without a press on Check again.
  useEffect(() => {
    setCheckMessage(null);
    setCheckError(null);
  }, [instance.instanceId, instance.snapshot.state, instance.snapshot.authenticated, instance.snapshot.setupAction]);
  const checkGate = useRef(false);
  /** An install command was started from this card (its Terminal opened), so the next check confirms it. */
  const installStarted = useRef(false);
  const checkAgain = async (npmAction?: "install-npm" | "update-npm") => {
    if (checkGate.current) return;
    checkGate.current = true;
    setChecking(true); setCheckError(null); setCheckMessage(null);
    try {
      if (npmAction) {
        setInstalling(true);
        await api(`/api/engine-management/${encodeURIComponent(instance.instanceId)}`, { method: "POST", body: JSON.stringify({ action: npmAction }) });
        setInstalling(false);
        installStarted.current = instance.driverKind !== "minimax";
      }
      const { instances, listed }: { instances: InstanceInfo[]; listed?: ListOrder } = await probeInstances("/api/instances?fresh=1", api);
      const current = instances.find((item) => item.instanceId === instance.instanceId);
      if (!current) throw new Error("This engine was not returned. Refresh Settings and try again.");
      dispatch({ type: "instances", instances, listed });
      if (current.snapshot.state === "available" && !current.snapshot.authUnverified && (!authRequired || current.snapshot.authenticated === true)) onReady?.();
      if (npmAction && current.driverKind === "minimax" && current.snapshot.state !== "available") {
        setCheckMessage("MiniMax is installed. Add your MiniMax API key, then check again.");
      } else setCheckMessage(current.driverKind === "minimax" && current.snapshot.state === "unavailable" ? t("setup.miniMaxHelp") : checkAgainMessage(current, { signInOnly: current.snapshot.state === "available" && needsSignIn(current), installStarted: installStarted.current, cloudIntent: intent === "cloud" }));
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : "Could not check this engine. Try again.");
    } finally { checkGate.current = false; setInstalling(false); setChecking(false); }
  };
  // Recheck after a browser/terminal account flow returns to Murage.
  const refreshRef = useRef(checkAgain);
  refreshRef.current = checkAgain;
  useEffect(() => {
    const refresh = () => { void refreshRef.current(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const modelsKeys = useModelsKeyConnections([instance]);
  // The route line's words are in the lazy Settings pack (lib/settings-copy.ts), and this card also draws on first-paint
  // screens (No Engines, a chat's error card, the set-up link), so it loads the pack before it draws that line.
  const routeLine = isNetworkOnly(instance) && instance.snapshot.state === "unavailable";
  const repair = instance.snapshot.setupAction === "repair" && instance.driverKind !== "fuigoAgent";
  const [routeWords, setRouteWords] = useState(() => repair && Boolean(sw("settings.route.fixName.repair")));
  useEffect(() => {
    if ((!routeLine && !repair) || routeWords) return;
    let live = true;
    void import("@/lib/settings-copy").then(() => { if (live) setRouteWords(true); });
    return () => { live = false; };
  }, [routeLine, repair, routeWords]);
  const install = instance.install;
  const installCommand = installCommandFor(install);
  const runtime = install?.nodeRuntime;
  const npm = installNeedsNode(install, installCommand);
  const nodeBlocked = npm
    && (!runtime?.nodeVersion || runtime.nodeProblem !== null || !runtime.npmVersion);
  const signInCommand = install?.signInCommand;
  const signInOnly = intent === "cloud" && (needsSignIn(instance) || (authRequired && instance.snapshot.state === "available"));
  /** Murage installs it on a press; the maker's own command stays behind "Other ways to install". */
  const oneButton = install?.native === true && Boolean(installCommand) && !signInOnly;
  const miniMaxKey = !repair && instance.driverKind === "minimax" && instance.snapshot.state === "unavailable";
  const signInHelp = instance.driverKind === "qwenAgent" ? t("setup.qwenHelp")
    : instance.driverKind === "deepseekAgent" ? t("setup.deepSeekHelp") : undefined;
  const outdated = !signInOnly && !repair && !miniMaxKey && Boolean(instance.snapshot.version) && instance.snapshot.state === "unavailable";
  const title = repair ? (routeWords ? sw("settings.route.fixName.repair", { engine: instance.displayName }) : instance.displayName)
    : signInOnly ? `Sign in to ${instance.displayName}` : outdated ? `Update ${instance.displayName}` : `Install ${instance.displayName}`;
  const recommendedModel = orderModels(instance.models?.options ?? []).find(option => option.id === instance.models?.default)?.label;
  const description = repair ? instance.snapshot.reason : miniMaxKey ? t("setup.miniMaxHelp") : outdated
    ? `${instance.snapshot.reason} Run this once, then check again.`
    : signInOnly
    ? signInHelp ?? t("engineSignIn.setupLine")
    : intent === "inject"
      ? "Install the engine once, then you can run it with local models; no cloud sign-in required."
      : `Install the command-line app once. Models will appear here as soon as it’s ready${signInCommand ? "; sign-in may follow" : ""}.`;

  if (instance.snapshot.state === "unavailable" && instance.snapshot.authUnverified) {
    return <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <p role="status">{checkMessage ?? t("connectorHealth.unverified", { app: instance.displayName })}</p>
      {checkError && <p role="alert" className="mt-2 text-danger">{checkError}</p>}
      {installing && <EngineInstallStop instanceId={instance.instanceId} onError={setCheckError} />}
      <button type="button" disabled={checking} onClick={() => void checkAgain()} className="mt-2 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink">
        {checking ? t("setup.checkingEngine") : t("common.checkAgain")}
      </button>
    </div>;
  }

  if (instance.driverKind === "fuigoAgent" && signInOnly) {
    return <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="text-[13px] font-semibold text-ink">{t("setup.fuigoIncluded")}</div>
      <p className="mt-1 mb-3 text-[12px] text-ink-secondary">Manage your Flux Router connection in Settings, then check this engine again.</p>
      <FluxKeyCard />
      {checking && <p role="status" className="mt-2 text-[12px] text-ink-secondary">Checking connection…</p>}
      {checkMessage && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{checkMessage}</p>}
      {checkError && <p role="alert" className="mt-2 text-[12px] text-danger">{checkError}</p>}
      {installing && <EngineInstallStop instanceId={instance.instanceId} onError={setCheckError} />}
      <button type="button" disabled={checking} onClick={() => void checkAgain()} className="mt-2 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink">{t("setup.checkConnection")}</button>
    </div>;
  }

  const desktop = canOpenSetupTerminal(window.muragebox, typeof document === "undefined" ? undefined : document);
  if (choiceBot && instance.driverKind !== "fuigoAgent" && (signInOnly || needsCli(instance) || authRequired)) {
    const installHere = !isCloudHome() && needsCli(instance) && !routeLine && install !== undefined;
    return <EngineChoice bot={choiceBot} onPickFlux={onPickFlux} messageId={messageId} instance={instance} onDone={() => void checkAgain()}>
      {signInOnly && signInHelp && !isCloudHome() && <p>{signInHelp}</p>}
      {onPickFlux && !isCloudHome() && (isNetworkOnly(instance) || serviceIdentity({ engine: instance.driverKind })?.account === "own-key") && <>
        {!(signInOnly && signInHelp) && <p>{instance.driverKind === "deepseekAgent" ? DEEPSEEK_KEY_NOTE : instance.install?.signInCommand ?? t("providerError.authentication.resolution")}</p>}
        {installing && <EngineInstallStop instanceId={instance.instanceId} onError={setCheckError} />}
        <button type="button" disabled={checking} onClick={() => void checkAgain()} className="min-h-11 rounded-lg border border-hairline/40 px-3">
          {checking ? t("setup.checkingEngine") : t("common.checkAgain")}
        </button>
        {checkMessage && <p role="status">{checkMessage}</p>}
        {checkError && <p role="alert">{checkError}</p>}
      </>}
      {installHere && <>
        {!install.native && !npm && installCommand && <p>{t("engineChoice.terminal")}</p>}
        <EngineSetup instance={instance} intent={intent} onReady={onReady} />
      </>}
      {desktop && instance.snapshot.signInAnswerIsLocalHint && instance.snapshot.reason && <SetUpCheck instance={instance} onReady={onReady} replyCheckOnly />}
    </EngineChoice>;
  }

  // A Cloud customer has no terminal and nothing to install: the home brings its engines. A signed-out one gets the same
  // button as the Inbox row; an install or a repair is not theirs to do, so nothing is drawn for it.
  if (isCloudHome()) {
    if (!signInOnly) return null;
    return <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="text-[13px] font-semibold text-ink">{title}</div>
      <InboxEngineSignIn row={{ id: instance.instanceId, name: instance.displayName, driverKind: instance.driverKind, usedBy: [] }} onDone={() => void checkAgain()} />
    </div>;
  }

  if (instance.driverKind === "fuigoAgent" && instance.snapshot.state === "unavailable" && instance.snapshot.setupAction === "repair") {
    return <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="text-[13px] font-semibold text-ink">Repair bundled {instance.displayName}</div>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">This engine is included with Murage but could not start. You do not need Node.js, npm or a separate engine installation.</p>
      <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{instance.snapshot.reason}</p>
      <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">Reinstall the official Murage package without deleting your workspace. If the problem continues, report your Murage version, operating system and installer type.</p>
      {installing && <EngineInstallStop instanceId={instance.instanceId} onError={setCheckError} />}
      <button type="button" disabled={checking} onClick={() => void checkAgain()}
        className="mt-3 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50">
        {checking ? t("setup.checkingEngine") : t("common.checkAgain")}
      </button>
      {checkMessage && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{checkMessage}</p>}
      {checkError && <p role="alert" className="mt-2 text-[12px] text-danger">{checkError}</p>}
    </div>;
  }

  // murage-releases#17 (MAIN-RULING 2026-12-02T11:43:16Z): an OpenAI-compatible engine only calls an API, so this card
  // never says Install. It reads the route line instead: ready on a Models key, else the one fix opens Models.
  if (routeLine) {
    if (!routeWords) return null;
    const route = routeState(null, instance, routeConnectionFor(instance, modelsKeys), null);
    return <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <EngineRow name={instance.displayName} state={route} onFix={(action) => dispatch(action === "addKey"
        ? { type: "toggleAppSettings", open: true, section: "models", anchor: "models-heading" }
        : { type: "toggleAppSettings", open: true, section: "engines" })} />
    </div>;
  }

  if (setUp && desktop && intent === "cloud" && setupStep(instance, { authRequired }) === "check") return <SetUpCheck instance={instance} className={className} onReady={onReady} replyCheckOnly={instance.snapshot.authUnverified} />;

  // A local hint leaves a rejection in place. Offer the existing real-reply
  // Check even while the marked snapshot still reads signed out.
  if (desktop && intent === "cloud" && instance.snapshot.signInAnswerIsLocalHint && instance.snapshot.authenticated === false && instance.snapshot.reason) {
    return <SetUpCheck instance={instance} className={className} onReady={onReady} onSigningIn={onSigningIn} replyCheckOnly />;
  }

  // Some engines are configured elsewhere (for example, a cloud computer
  // token) and intentionally have no install descriptor.
  if (!install) {
    return (
      <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
        <div className="text-[13px] font-semibold text-ink">{instance.displayName} isn’t ready</div>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
          {instance.snapshot.reason ?? "This engine is not available on this machine."}
        </p>
      </div>
    );
  }

  return (
    <div className={cn("rounded-xl border border-hairline/40 bg-control/30 p-3", className)}>
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-inset text-ink-secondary">
          {signInOnly ? <LogIn size={14} /> : <Download size={14} />}
        </span>
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-ink">{miniMaxKey ? instance.displayName : title}</div>
          {!oneButton && <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{description}</p>}
          {!oneButton && !signInOnly && !repair && !outdated && needsCli(instance) && !isCloudHome() && (
            <p className="mt-1 text-[12px] text-ink-secondary">{t("engineCheck.restart", { app: instance.displayName })}</p>
          )}
          {intent !== "inject" && recommendedModel && (instance.driverKind === "claudeAgent" || instance.driverKind === "codex") && <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("setup.recommendedModel", { model: recommendedModel })}</p>}
          {/* Spec V5: the one first-run line that mentions local models now
              reaches the section that manages them, instead of leaving the
              reader to find where "local models" live. */}
          {intent === "inject" && localEngineSupport(instance.driverKind) === "tools" && (
            <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
              <button type="button" onClick={openLocalModels} className="text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                Set up {LOCAL_MODELS_TITLE.toLowerCase()} under Models → {LOCAL_MODELS_TITLE}
              </button>
            </p>
          )}
        </div>
      </div>

      {signInOnly ? (
        <EngineSignInButton className="mt-3" quiet={signInSecondary} instanceId={instance.instanceId} name={instance.displayName} command={signInCommand} startOpen={installedHere} onOpen={() => onSigningIn?.(true)} onDone={() => { onSigningIn?.(false); void checkAgain(); }} />
      ) : install.native ? (
        desktop ? <Loaded part={Management}><Management.Component instance={instance} onInstalled={() => { setInstalledHere(installCommand !== null); onInstalled?.(); }} /></Loaded> : <p className="mt-3 rounded-lg bg-inset px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">{t("projects.work.needsApp")}</p>
      ) : installCommand && !showCommand && !(desktop && npm) ? (
        <button type="button" data-show-install-command onClick={() => setSettingsMode("advanced")} className="mt-3 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink hover:bg-raised-hover">Show how to install it</button>
      ) : nodeBlocked ? (
        <div className="mt-3 rounded-lg bg-inset px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
          <p>{runtime?.nodeProblem === "unsupported"
            ? t("setup.nodeUnsupported", { name: instance.displayName })
            : (!runtime?.nodeVersion || runtime.nodeProblem) && install.nodeMinimum
              ? t("setup.nodeMissing", { name: instance.displayName, min: install.nodeMinimum })
              : t("setup.npmMissing")}</p>
          <a href="https://nodejs.org/" target="_blank" rel="noreferrer"
            className="mt-1 inline-flex items-center gap-1.5 font-medium text-accent hover:underline">
            <ExternalLink size={12} /> {t("setup.getNode")}
          </a>
        </div>
      ) : desktop && npm ? (
        <button type="button" disabled={checking} onClick={() => void checkAgain(outdated ? "update-npm" : "install-npm")}
          className="mt-3 rounded-lg bg-accent px-3 py-2 text-[12px] font-medium text-white disabled:opacity-50">
          {checking ? t("engineInstall.finishing") : title}
        </button>
      ) : installCommand ? (
        <CommandRow key={installCommand} command={installCommand} instanceId={instance.instanceId} action="install" onTerminalOpened={() => { installStarted.current = true; }} actionLabel={t("setup.openInstall")} />
      ) : (
        <p className="mt-3 rounded-lg bg-inset px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
          There isn’t a one-line installer for this platform. Use the setup guide below.
        </p>
      )}

      {installing && <EngineInstallStop instanceId={instance.instanceId} onError={setCheckError} />}
      <button type="button" disabled={checking} onClick={() => void checkAgain()}
        className="mt-3 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50">
        {checking ? t("setup.checkingEngine") : t("common.checkAgain")}
      </button>
      {checkMessage && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{checkMessage}</p>}
      {checkError && <p role="alert" className="mt-2 text-[12px] text-danger">{checkError}</p>}

      {!signInOnly && instance.driverKind === "copilotAgent" && (
        <div className="mt-3 text-[12px] leading-relaxed text-ink-secondary">
          <p>{t("engines.copilot.preview")}</p>
          {showCommand && <p className="mt-1">{t("setup.copilotNpmFallback")}</p>}
        </div>
      )}

      {oneButton && desktop && <details className="mt-3 text-[12px] text-ink-secondary">
        <summary className="w-fit cursor-pointer">{t("engineInstall.otherWays")}</summary>
        <CommandRow command={installCommand!} instanceId={instance.instanceId} action="install" onTerminalOpened={() => { installStarted.current = true; }} actionLabel={t("setup.openInstall")} />
        <p className="mt-2">{t("engineCheck.restart", { app: instance.displayName })}</p>
      </details>}

      {install.docsUrl && opensPurchasePages() && (
        <a
          href={install.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-2.5 flex w-fit items-center gap-1.5 text-[12px] font-medium text-accent hover:underline"
        >
          <ExternalLink size={12} /> View setup guide
        </a>
      )}
    </div>
  );
}
