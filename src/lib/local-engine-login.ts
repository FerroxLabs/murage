// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Engine sign-in on the desktop (design ENGINE-SIGNIN-SIMPLE-1014.md). This is the renderer's side of
// window.muragebox.localEngineLogin. Main starts the engine's own login with no output reaching Murage; the engine opens
// the browser. The window sends only an instance id and a session id, and hears only progress and the final word.
// electron/engine-login-local.d.mts carries the same shape; a test pins the channel list.
// This loads with the dialog. What a button needs at first paint is in engine-signin-surface.ts.

export const LOCAL_ENGINE_LOGIN_CHANNELS = [
  "local-engine-login:preview",
  "local-engine-login:start",
  "local-engine-login:stop",
  "local-engine-login:open-terminal",
  "local-engine-login:data",
  "local-engine-login:closed",
] as const;

/** headless: main runs the sign-in and the engine opens the browser. terminal: one button opens a real terminal with it running. none: the plain line. */
export type LocalEngineLoginKind = "headless" | "terminal" | "none";
export type LocalEngineLoginResultWord = "signed-in" | "not-finished" | "stopped" | "failed" | "timeout" | "api-key-configured";

export type LocalEngineLoginFailure = { ok: false; code: string; message: string };
export type LocalEngineLoginPreview = { ok: true; kind: LocalEngineLoginKind; driverKind?: string; label: string; accountRoot: string; accountCommand?: string } | LocalEngineLoginFailure;
export type LocalEngineLoginStartResult = { ok: true; id: string } | LocalEngineLoginFailure;
export type LocalEngineLoginActionResult = { ok: true } | LocalEngineLoginFailure;

/** Progress only: the probe saw this engine sign in. */
export interface LocalEngineLoginData { id: string; finishing?: boolean; testing?: boolean }
export interface LocalEngineLoginClosed { id: string; result: LocalEngineLoginResultWord; resumed?: boolean; waiting?: number; freshLogin?: boolean; replyProof?: string; message?: string }

export interface LocalEngineLoginBridge {
  /** What the dialog names before anything starts. Starts nothing. */
  preview(request: { instanceId: string }): Promise<LocalEngineLoginPreview>;
  /** An explicit sign-in press. */
  start(request: { instanceId: string; scoped?: boolean }): Promise<LocalEngineLoginStartResult>;
  /** handoff: another way of signing in follows. Without it this is a Cancel, which also ends a waiting message. */
  stop(request: { id: string; handoff?: true }): Promise<LocalEngineLoginActionResult>;
  /** Takes no command text: main builds what runs, and stops a running sign-in of this engine first. */
  openTerminal(request: { instanceId: string; scoped?: boolean }): Promise<LocalEngineLoginStartResult>;
  onData(listener: (payload: LocalEngineLoginData) => void): () => void;
  onClosed(listener: (payload: LocalEngineLoginClosed) => void): () => void;
}

export interface LocalLoginState {
  phase: "loading" | "ready" | "waiting" | "finishing" | "refused" | "closed";
  kind?: LocalEngineLoginKind;
  driverKind?: string;
  label?: string;
  accountRoot?: string;
  accountCommand?: string;
  slow?: boolean;
  testing?: boolean;
  terminal: "idle" | "opening" | "opened" | "failed";
  result?: LocalEngineLoginResultWord;
  code?: string;
  resumed?: boolean;
  /** Questions this sign-in left for the owner to send. */
  waiting?: number;
  freshLogin?: boolean; replyProof?: string;
  message?: string;
}

export const LOCAL_LOGIN_START: LocalLoginState = { phase: "loading", terminal: "idle" };
export const LOCAL_LOGIN_TERMINAL_OFFER_MS = 45_000;

export interface LocalLoginSession {
  open(): Promise<void>;
  reopen(): Promise<void>;
  openTerminal(): Promise<void>;
  stop(): Promise<boolean>;
}

type Progress = LocalEngineLoginData | LocalEngineLoginClosed;

/** One dialog at a time. Only an explicit sign-in press may skip the account preview. */
export function openLocalLogin({ bridge, instanceId, scoped, autoStart, onState, timers = globalThis }: {
  bridge: LocalEngineLoginBridge; scoped?: boolean; autoStart?: boolean; instanceId: string;
  onState(state: LocalLoginState, signal: AbortSignal): void; timers?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
}): LocalLoginSession {
  let state = LOCAL_LOGIN_START;
  let id: string | null = null;
  // The sign-in left for another way. Until that way has run, Close must still end this one.
  let leaving: string | null = null;
  const controller = new AbortController();
  const { signal } = controller;
  let launching = false;
  let slowTimer: ReturnType<typeof setTimeout> | null = null;
  const request = scoped ? { instanceId, scoped } : { instanceId };
  const show = (next: LocalLoginState) => { if (!signal.aborted) { state = next; onState(next, signal); } };
  const clearSlow = () => { if (slowTimer) timers.clearTimeout(slowTimer); slowTimer = null; };

  // A fast program can exit before the start answer gives us its id.
  const early: Progress[] = [];
  const incoming = (event: Progress) => {
    if (signal.aborted) return;
    if (id === null && launching) { early.push(event); return; }
    if (event.id !== id || !("result" in event) && !event.finishing) return;
    clearSlow();
    if ("result" in event) {
      id = null;
      if (event.result !== "failed") leaving = null;
      show({ ...state, phase: "closed", result: event.result, resumed: event.resumed, waiting: event.waiting, freshLogin: event.freshLogin, replyProof: event.replyProof, message: event.message });
    } else if (event.finishing) show({ ...state, phase: "finishing", testing: event.testing });
  };
  const offData = bridge.onData(incoming);
  const offClosed = bridge.onClosed(incoming);

  async function launch(windowOnly: boolean) {
    if (signal.aborted || launching || state.kind === "none" || !state.kind) return;
    launching = true;
    clearSlow();
    const previous = id;
    leaving = id ?? leaving;
    id = null;
    const { kind, label, driverKind, accountRoot, accountCommand } = state;
    const waiting: LocalLoginState = { kind, label, driverKind, accountRoot, accountCommand, phase: "waiting", terminal: windowOnly ? "opening" : "idle" };
    show(waiting);
    if (previous) {
      const ended = await bridge.stop({ id: previous, handoff: true }).catch(() => null);
      if (signal.aborted) return;
      if (!ended || !ended.ok && ended.code !== "not-open") {
        id = previous;
        leaving = null;
        launching = false;
        show({ ...waiting, phase: "refused", code: "unreachable" });
        return;
      }
    }
    early.length = 0;
    const result = await (windowOnly ? bridge.openTerminal(request) : bridge.start(request))
      .catch((): LocalEngineLoginFailure => ({ ok: false, code: "unreachable", message: "" }));
    launching = false;
    if (!result.ok) {
      const failed = result.code === "terminal-failed" || result.code === "no-terminal";
      show({ ...waiting, phase: failed ? "closed" : "refused", result: failed ? "not-finished" : undefined,
        terminal: failed ? "failed" : "idle", code: result.code });
      return;
    }
    if (signal.aborted) { void bridge.stop({ id: result.id }).catch(() => {}); return; }
    id = result.id;
    if (windowOnly) show({ ...waiting, terminal: "opened" });
    else slowTimer = timers.setTimeout(() => show({ ...state, slow: true }), LOCAL_LOGIN_TERMINAL_OFFER_MS);
    for (const event of early.splice(0)) incoming(event);
  }

  void bridge.preview({ instanceId }).catch((): LocalEngineLoginFailure => ({ ok: false, code: "unreachable", message: "" })).then(result => {
    if (signal.aborted) return;
    if (!result.ok) { show({ ...LOCAL_LOGIN_START, phase: "refused", code: result.code }); return; }
    const { kind, driverKind, label, accountRoot, accountCommand } = result;
    state = { ...LOCAL_LOGIN_START, phase: "ready", kind, driverKind, label, accountRoot, accountCommand };
    const named = driverKind === "claudeAgent" && instanceId !== "claude"
      || driverKind === "codex" && instanceId !== "codex"
      || driverKind === "grokAgent" && instanceId !== "grok";
    if (autoStart && kind === "headless" && !named) void launch(false);
    else show(state);
  });

  return {
    async open() { if (state.phase === "ready") await launch(false); },
    reopen: () => launch(false),
    openTerminal: () => launch(true),
    async stop() {
      if (signal.aborted) return true;
      controller.abort();
      clearSlow();
      offData();
      offClosed();
      const open = id ?? leaving;
      if (open === null) return true;
      const result = await bridge.stop({ id: open }).catch(() => null);
      return !!result && (result.ok || result.code === "not-open");
    },
  };
}
