// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CheckCircle2, Clock, Loader2 } from "lucide-react";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { t } from "@/lib/i18n";
import { LOCAL_LOGIN_START, openLocalLogin, type LocalEngineLoginBridge, type LocalLoginSession, type LocalLoginState } from "@/lib/local-engine-login";
import { en } from "@/locales";
import words from "@/locales/en.json?signin-words";
import { useStoreIfAny } from "@/state/store";
import { CommandLine, type SignInReceipt } from "./EngineSignInButton";
import { ProviderMark } from "./ProviderIcons";
import { BOX_DIALOG, BoxBody, BoxHead } from "./ui/BoxShell";
import { Button } from "./ui/Button";

Object.assign(en, words);

type Actions = Pick<LocalLoginSession, "open" | "openTerminal" | "reopen"> & { retry(): void; close(): void };
const button = "h-auto min-h-11 max-w-full whitespace-normal rounded-[10px] px-[18px] text-sm leading-5 max-[520px]:w-full";
const small = "text-[12.5px] leading-[18px] text-ink-secondary";

function content(state: LocalLoginState, label: string, actions: Actions, plan: boolean) {
  const { phase, result, terminal, code } = state;
  const only = state.kind === "terminal";
  const retry = only ? actions.openTerminal : actions.reopen;
  const line = (key: keyof typeof en) => t(key, { label });
  if (state.kind === "none" || state.message) return {
    title: state.message ? label : line("signInWindow.startFailed"), body: state.message,
    main: t("engineSignIn.close"), press: actions.close, single: true,
  };
  if (code === "api-key-configured" || result === "api-key-configured") return {
    title: t("signInWindow.codex"), body: t("signInWindow.billing"), main: t("signInWindow.keep"), press: actions.close,
  };
  if (code === "no-browser") return {
    title: t("modelSignIn.error.browser"), body: line("signInWindow.explain"), main: t("signInWindow.open"), press: actions.openTerminal,
  };
  if (code === "busy") return { title: t("signInWindow.busy"), body: t("signInWindow.finishFirst"), main: t("engineSignIn.close"), press: actions.close, single: true };
  if (code === "unreachable" || code === "closing") return {
    title: t("signInWindow.starting"), body: t("signInWindow.moment"), main: t("engineSignIn.tryAgain"), press: state.kind ? retry : actions.retry,
  };
  if (phase === "refused" || result === "failed") return {
    title: line("signInWindow.startFailed"), body: t("signInWindow.unchanged"), main: t("engineSignIn.tryAgain"), press: state.kind ? retry : actions.retry,
  };
  if (phase === "ready") return {
    title: !plan ? line("engineSignIn.title") : label === "Claude" ? t("signInWindow.subscription") : line("signInWindow.plan"),
    body: line(only ? "signInWindow.only" : "signInWindow.intro"),
    main: only ? t("signInWindow.open") : t("engineSignIn.button", { name: label }), press: only ? actions.openTerminal : actions.open,
    quiet: t("signInWindow.later"), folder: true,
  };
  if (phase === "finishing") return {
    title: line("signInWindow.check"), body: t("signInWindow.duration"), status: line(state.testing ? "signInWindow.testing" : "signInWindow.checking"),
    main: t("engineSignIn.cancel"), press: actions.close, single: true, secondary: true,
  };
  if (phase === "waiting") {
    const quiet = t("engineSignIn.cancel");
    if (terminal === "opened") return {
      title: t("signInWindow.window"), body: line("signInWindow.opened"), status: line("signInWindow.waiting"),
      main: t("signInWindow.reopen"), press: actions.openTerminal, secondary: true, quiet,
    };
    return {
      title: line(state.slow ? "signInWindow.slow" : "signInWindow.finish"),
      body: line(state.slow ? "signInWindow.missing" : "signInWindow.browser"),
      status: line(state.slow ? "signInWindow.still" : "signInWindow.waiting"),
      main: t("signInWindow.again"), press: actions.reopen, secondary: !state.slow, quiet, folder: !state.slow,
    };
  }
  if (terminal === "failed") return {
    title: t("signInWindow.failed"), body: t("signInWindow.unavailable"), main: t("engineSignIn.tryAgain"), press: actions.openTerminal,
  };
  if (result === "timeout") return {
    title: t("signInWindow.timeout"), body: t("signInWindow.limit"), status: t("signInWindow.stopped"),
    main: t("signInWindow.restart"), press: retry,
  };
  if (result === "signed-in" && state.waiting) return {
    title: line("signInWindow.success"), body: state.resumed ? line("signInWindow.sending") : undefined,
    status: state.waiting === 1 ? t("signInWindow.waitingOne") : t("signInWindow.waitingMany", { count: state.waiting }),
    main: t("signInWindow.done"), press: actions.close, single: true,
  };
  if (result === "signed-in") return {
    title: line("signInWindow.success"), body: t("signInWindow.closing"), status: line(state.resumed ? "signInWindow.sending" : "signInWindow.ready"),
    main: t("signInWindow.done"), press: actions.close, single: true,
  };
  return {
    title: line("signInWindow.negative"), body: line(only ? "signInWindow.explain" : "signInWindow.retry"),
    main: t(only ? "signInWindow.open" : "engineSignIn.tryAgain"), press: retry, alternative: !only,
  };
}

export function signInName(driverKind: string | undefined, name: string) {
  return driverKind === "claudeAgent" ? "Claude" : driverKind === "codex" ? "ChatGPT" : driverKind === "grokAgent" ? "Grok" : name;
}

export function EngineSignInBody({ state, name, command, actions, notice, plan = false }: { plan?: boolean; state: LocalLoginState; name: string; command?: string; actions: Actions; notice?: string }) {
  const label = signInName(state.driverKind, state.label || name);
  command = state.accountCommand ?? command;
  if (state.result === "stopped") return null;
  if (state.phase === "loading" || state.terminal === "opening") return <>
    <p role="status">{t("engineSignIn.gettingReady", { label })}</p>
    <Button className={`mt-6 ${button}`} onClick={actions.close}>{t("engineSignIn.cancel")}</Button>
  </>;
  const view = content(state, label, actions, plan);
  const success = state.result === "signed-in";
  const [before, after] = t("signInWindow.folder").split("{folder}");
  const status = view.status && <div role="status" className={`mt-4 flex items-start gap-2 font-medium ${success ? "text-sm leading-[21px] min-[521px]:pr-5" : "text-[13.5px] leading-5 text-ink-secondary"}`}>
    {success ? <CheckCircle2 aria-hidden size={16} className="mt-0.5 shrink-0 text-success" />
      : state.result === "timeout" ? <Clock aria-hidden size={16} className="mt-0.5 shrink-0" />
      : <Loader2 aria-hidden size={16} className="mt-0.5 shrink-0 motion-safe:animate-spin" />}
    {view.status}
  </div>;
  return <>
    <BoxHead className="justify-start gap-3.5">
      {state.driverKind && state.driverKind !== "copilotAgent" && <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-ink/10 empty:hidden">
        <ProviderMark officialOnly driverKind={state.driverKind} size={24} />
      </span>}
      <h2 className="min-w-0 text-lg font-semibold leading-[26px]">{view.title}</h2>
    </BoxHead>
    <BoxBody className="-mx-1.5 px-1.5 pb-1.5">
      {success && status}
      {view.body && <p className={`text-sm leading-[21px] text-ink-secondary ${success ? "mt-1.5" : "mt-3.5"}`}>{view.body}</p>}
      {state.kind === "none" && <div className="mt-3.5 text-sm" role="status">{command
        ? <CommandLine command={command} name={label} />
        : t("providerError.named.signIn.resolution", { service: label })}</div>}
      {!success && status}
      {notice && <p role="status" className="mt-2 text-sm text-ink-secondary">{notice}</p>}
      <div className="mt-6 flex flex-wrap items-center gap-2.5 max-[520px]:flex-col">
        <Button className={button} kind={view.secondary ? "secondary" : "primary"} onClick={view.press}
          data-engine-signin-open={state.phase === "ready" || undefined} data-engine-signin-retry={state.phase === "refused" || undefined}
          data-engine-signin-terminal={view.press === actions.openTerminal || undefined}>{view.main}</Button>
        {state.terminal === "failed" && state.kind === "headless" && <Button className={button} onClick={actions.reopen}>{t("signInWindow.instead")}</Button>}
        {!view.single && <Button className={button} kind="quiet" onClick={actions.close}>{view.quiet ?? t("engineSignIn.close")}</Button>}
      </div>
      {state.phase === "waiting" && state.slow && <button type="button" className="mt-2 min-h-11 rounded-md text-left text-[13.5px] font-medium underline underline-offset-2 max-[520px]:w-full" data-engine-signin-terminal onClick={actions.openTerminal}>{t("signInWindow.another")}</button>}
      {state.code === "no-browser" && command && <CommandLine command={command} name={label} />}
      {view.alternative && <div className="mt-6 border-t border-hairline/30 pt-5">
        <h3 className="text-sm font-semibold leading-[21px]">{t("signInWindow.alternative")}</h3>
        <p className="mt-1 text-[13.5px] leading-5 text-ink-secondary">{t("signInWindow.explain", { label })}</p>
        <Button className={`mt-3.5 ${button}`} data-engine-signin-terminal onClick={actions.openTerminal}>{t("signInWindow.open")}</Button>
      </div>}
      {state.phase === "ready" && <p className={`mt-5 ${small}`}>{t("signInWindow.all", { label })}</p>}
      {view.folder && state.accountRoot && <details className={`mt-0.5 ${small}`}>
        <summary className="inline-flex min-h-11 cursor-pointer items-center rounded-md underline underline-offset-2">{t("signInWindow.saved")}</summary>
        <p data-signin-account>{before}<code className="break-all text-ink">{state.accountRoot}</code>{after}</p>
      </details>}
    </BoxBody>
  </>;
}

export function EngineSignInDialog({ layerLifecycle, bridge, instanceId, name, command, autoStart, onSignedIn, onClose: requestedClose }: {
  layerLifecycle?: LoadedLayerProps; bridge: LocalEngineLoginBridge; instanceId: string; name: string; command?: string; autoStart?: boolean;
  onSignedIn?: (signal: AbortSignal, freshLogin?: boolean, replyProof?: string) => Promise<SignInReceipt | undefined>; onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const native = useNativeDialogLayer(dialog, { name: "engine-sign-in", returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  const session = useRef<LocalLoginSession | null>(null);
  const closing = useRef(false);
  const close = async () => {
    if (closing.current) return;
    closing.current = true;
    if (await session.current?.stop() === false) {
      closing.current = false;
      setState(previous => ({ ...previous, phase: "closed", terminal: "idle", message: t("signInWindow.negative", { label: signInName(previous.driverKind, previous.label || name) }) }));
      return;
    }
    native.dismiss(requestedClose);
    if (state.waiting) void refresh?.().catch(() => {});
  };
  const store = useStoreIfAny();
  const refresh = store?.refreshInstances;
  const snapshot = store?.state.instances.find(row => row.instanceId === instanceId)?.snapshot;
  const plan = snapshot?.state === "available" && snapshot.authenticated === true && !snapshot.authUnverified && snapshot.billing === "subscription";
  const [notice, setNotice] = useState("");
  const [state, setState] = useState<LocalLoginState>(LOCAL_LOGIN_START);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => { native.show(); }, []);
  useLayoutEffect(() => {
    const current = openLocalLogin({ bridge, instanceId, autoStart, scoped: !!onSignedIn, onState: async (next, signal) => {
      if (next.result === "stopped") { close(); return; }
      if (next.result === "signed-in") {
        if (onSignedIn && (next.freshLogin || next.replyProof || next.terminal !== "opened")) {
          setState({ ...next, phase: "finishing", result: undefined });
          const receipt = await onSignedIn(signal, next.freshLogin, next.replyProof).catch(() => undefined);
          if (signal.aborted) return;
          setNotice(receipt?.notice ?? "");
          next = { ...next, resumed: receipt?.resumed === true };
        }
        // A fresh list can take away the row this window was opened from. What still waits is read first.
        if (!next.waiting) void refresh?.().catch(() => {});
      }
      setState(next);
    } });
    session.current = current;
    return () => { current.stop(); session.current = null; };
  }, [bridge, instanceId, autoStart, attempt]);
  useEffect(() => {
    dialog.current?.querySelector("button")?.focus();
    // What still waits for the owner stays until it is read.
    if (state.result !== "signed-in" || state.waiting) return;
    const timer = setTimeout(close, 3000);
    return () => clearTimeout(timer);
  }, [state]);
  const actions: Actions = {
    open: async () => { await session.current?.open(); },
    reopen: async () => { await session.current?.reopen(); },
    openTerminal: async () => { await session.current?.openTerminal(); },
    retry: () => { setState(LOCAL_LOGIN_START); setAttempt(value => value + 1); },
    close,
  };
  return <dialog ref={dialog} aria-label={t("engineSignIn.title", { label: state.label || name })} data-engine-signin-dialog
    onCancel={event => { event.preventDefault(); void close(); }} onClose={() => { if (!dialog.current?.open) close(); }}
    className={`${BOX_DIALOG} m-auto w-[min(480px,calc(100vw-24px))] max-w-none rounded-[18px] border border-hairline/50 bg-card p-7 pb-[22px] text-left text-ink shadow-(--pop-shadow) [overflow-wrap:anywhere] backdrop:bg-black/50 [[data-skin=light]_&]:backdrop:bg-black/20 max-[520px]:p-5 max-[520px]:pb-3.5`}>
    <EngineSignInBody plan={plan} state={state} name={name} command={command} actions={actions} notice={notice} />
  </dialog>;
}
