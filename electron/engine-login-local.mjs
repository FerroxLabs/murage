import { stopLoginChild } from "./engine-login-terminal.mjs";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Engine sign-in on this computer (1.0.14, design ENGINE-SIGNIN-SIMPLE-1014.md). Runs in Electron MAIN only.
// The rule: no sign-in output enters Murage. The server hands a fixed recipe; main starts the engine's own login with all
// three stdio on ignore; the engine opens the owner's browser and stores its own token; the probe says when it is done.
//   - Preview reads the engine and folder. Only an explicit sign-in press starts the program.
//   - A session is registered before any await, starts are refused during quit, and the owned tree is ended and awaited
//     on stop, window destroy, timeout and quit.
//   - Natural child exit plus a re-probe decides the result. A probe never ends a child, with one exception: a change from
//     signed out to signed in shows Finishing and gives the child 30 seconds to leave by itself.
//   - A session that started signed in ignores the flag, because a stale login reads true. It ends only on child exit, and
//     Signed in then needs one real reply to pass.
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

function linuxBrowserAvailable(env) {
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return (env.PATH ?? "").split(":").some(dir => dir.startsWith("/") &&
    ["xdg-open", "gio", "gnome-open", "kde-open", "x-www-browser", "firefox", "chromium", "google-chrome"].some(name => {
      const file = join(dir, name);
      try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
    }));
}

export const LOCAL_ENGINE_LOGIN_CHANNELS = Object.freeze({
  preview: "local-engine-login:preview",
  start: "local-engine-login:start",
  stop: "local-engine-login:stop",
  openTerminal: "local-engine-login:open-terminal",
  data: "local-engine-login:data", // main -> renderer
  closed: "local-engine-login:closed", // main -> renderer
});

export const LOCAL_ENGINE_LOGIN_LIMITS = Object.freeze({ totalMs: 25 * 60_000, probeMs: 5_000, finishMs: 30_000, replyMs: 120_000, killGraceMs: 3_000, killForceMs: 1_000, supervisorPollMs: 2_000 });

export const LOCAL_COPY = Object.freeze({
  badRequest: "That sign-in request isn't valid.",
  busy: "Another sign-in is already open. Finish or close it first.",
  closing: "Murage is closing.",
  notOpen: "That sign-in isn't open any more.",
  noTerminal: "The sign-in window didn't open.",
  terminalFailed: "The sign-in window didn't open.",
  startFailed: "This engine's sign-in didn't start.",
  unreachable: "Murage isn't ready yet. Try again in a moment.",
  apiKeyConfigured: "Codex is signed in with an API key.",
});

const validRecipe = (recipe) => Boolean(recipe) && ["headless", "terminal", "none"].includes(recipe.kind) && Array.isArray(recipe.argv) && recipe.argv.every((part) => typeof part === "string")
  && recipe.env && typeof recipe.env === "object";

const newSession = (id, instanceId, sender, kind) => ({ id, instanceId, sender, recipe: null, kind, child: null, supervisor: null, launching: null, started: false, over: false,
  checks: [], interrupt: null, interrupted: null, exited: false, exitCode: null, startedSignedIn: null, flipped: false, probing: false, onExit: [], ending: null, totalTimer: null, watchTimer: null, settleTimer: null });

/**
 * @param deps.api (path, body?, options?) => Promise<{ status: number, body: any }>: the local server with the desktop's proof.
 * @param deps.spawn node's spawn. @param deps.killTree (child, signal) => void: the child's whole owned tree.
 * @param deps.launchTerminal (recipe) => Promise<{ ok, supervisor?, code? }>.
 */
export function createLocalEngineLogin({ platform = process.platform, native, api, spawn, killTree, launchTerminal, timers = globalThis, log = () => {}, limits: overrides = {}, newId = randomUUID }) {
  if (typeof api !== "function" || typeof spawn !== "function" || typeof killTree !== "function") throw new TypeError("api, spawn and killTree are required");
  const limits = { ...LOCAL_ENGINE_LOGIN_LIMITS, ...overrides };
  const sendTo = (sender, channel, payload) => { try { if (sender && !sender.isDestroyed?.()) sender.send(channel, payload); } catch { /* window gone */ } };
  let active = null;
  let quitting = false;
  // Sign-ins left for another way of signing in, by id. Until that way runs, only Cancel or close can end their waiting message.
  const handed = new Map();

  function release(id) {
    const session = handed.get(id);
    handed.delete(id);
    session?.sender?.removeListener?.("destroyed", session.destroyed);
    return session;
  }

  function hold(session) {
    handed.set(session.id, session);
    session.sender?.removeListener?.("destroyed", session.destroyed);
    session.sender?.once?.("destroyed", session.destroyed);
  }

  async function retire(session, cancelWaiting) {
    const attempt = session.recipe?.attempt ?? session.replaces?.recipe?.attempt;
    if (!attempt) return;
    try {
      await tracked(api("/api/engine-signin-recipe", { instanceId: session.instanceId, cancelAttempt: attempt, ...(!session.scoped && cancelWaiting && { cancelWaiting: true }) }, { timeoutMs: limits.killGraceMs }));
    } catch { /* The next start also retires this attempt. */ }
  }

  function own(session) {
    const previous = [...handed.values()].find(left => left.instanceId === session.instanceId && left.sender === session.sender);
    if (previous) session.replaces = release(previous.id);
    active = session;
    session.destroyed = () => {
      if (active === session) void finish(session, "stopped");
      else if (handed.get(session.id) === session) void retire(release(session.id), true);
    };
    session.sender?.once?.("destroyed", session.destroyed);
  }

  async function readRecipe(instanceId, signingIn = false) {
    try {
      const reply = await api("/api/engine-signin-recipe", { instanceId, ...(signingIn && { signingIn }) });
      if (reply.status === 200 && validRecipe(reply.body)) return { recipe: reply.body };
      return { code: reply.status === 404 ? "not-found" : "unreachable" };
    } catch { return { code: "unreachable" }; }
  }

  async function probe(instanceId) {
    try {
      const reply = await api("/api/engine-signin-probe", { instanceId, signingIn: true });
      if (reply.status === 200) return {
        authenticated: typeof reply.body?.authenticated === "boolean" ? reply.body.authenticated : null,
        apiKeyConfigured: reply.body?.apiKeyConfigured === true,
      };
    } catch { /* the probe could not answer */ }
    return { authenticated: null, apiKeyConfigured: false };
  }

  // The dialog can close before a test message or send finishes. Quit still owns those requests.
  const pending = new Set();
  async function tracked(request) {
    pending.add(request);
    try { return await request; } finally { pending.delete(request); }
  }

  /** The sign-in finished: tell the server, so a rejection from before it stops marking this engine signed out. */
  async function confirmSignedIn(session, fresh) {
    if (session.scoped) { session.resumable = true; return; }
    try {
      deadline(session, limits.finishMs);
      const reply = await tracked(api("/api/engine-signin-probe", { instanceId: session.instanceId, signedIn: true, ...(session.recipe.attempt && { attempt: session.recipe.attempt }), ...(!fresh && { setupOnly: true }), ...(session.replyProof && { replyProof: session.replyProof }) }, { signal: session.cancelChecks.signal }));
      session.resumed = reply.status === 200 && reply.body?.resumed === true;
      session.waiting = reply.status === 200 && Number.isSafeInteger(reply.body?.waiting) ? reply.body.waiting : 0;
    } catch { /* the mark ends by itself */ }
  }

  /** Only after the sign-in program has left. */
  async function realReply(session) {
    try {
      // A real reply gets its own budget after the short account checks.
      deadline(session, limits.replyMs);
      sendTo(session.sender, LOCAL_ENGINE_LOGIN_CHANNELS.data, { id: session.id, finishing: true, testing: true });
      const attempt = session.recipe.attempt;
      const reply = await tracked(api("/api/engine-setup-check", { instanceId: session.instanceId, signingIn: true, ...(attempt && { attempt }) }, { timeoutMs: limits.replyMs, signal: session.cancelChecks.signal }));
      if (session.interrupted || reply.status !== 200) return false;
      if ((reply.body?.result === "limit" || reply.body?.result === "refused") && typeof reply.body.line === "string" && !/\bterminal\b/i.test(reply.body.line)) session.message = reply.body.line;
      if (reply.body?.result !== "ready") return false;
      session.replyProof = reply.body.replyProof;
      session.renewed = !!attempt && !!session.replyProof && reply.body.renewed === true;
      return true;
    } catch { return false; }
  }

  async function endChild(session) {
    const child = session.child;
    if (!child || session.exited) return true;
    const closed = new Promise(resolve => {
      let last;
      const force = timers.setTimeout(() => {
        try {
          if (platform === "darwin") killTree(child, "SIGKILL");
          else child.kill("SIGKILL");
        } catch { /* only the exit confirms success */ }
        last = timers.setTimeout(resolve, limits.killForceMs);
      }, limits.killGraceMs);
      session.onExit.push(() => { timers.clearTimeout(force); if (last) timers.clearTimeout(last); resolve(); });
    });
    let stopped = true;
    try {
      if (platform === "darwin") killTree(child, "SIGTERM");
      else stopped = await stopLoginChild(child, session.recipe, native, platform);
    } catch { stopped = false; }
    await closed;
    return stopped && session.exited;
  }

  async function checkLogin(session, outcome) {
    const leftClean = outcome === "exited" && session.child !== null && session.exitCode === 0;
    let signedIn, apiKeyConfigured;
    // The program may leave before the account store reflects its write.
    for (;;) {
      ({ authenticated: signedIn, apiKeyConfigured } = await probe(session.instanceId));
      if (session.interrupted || quitting) return "stopped";
      session.checks.push(apiKeyConfigured ? "key" : signedIn === null ? "unknown" : signedIn ? "in" : "out");
      if (apiKeyConfigured) return "api-key-configured";
      if (signedIn !== false || outcome !== "exited") break;
      await new Promise(resolve => { session.retryTimer = timers.setTimeout(resolve, limits.probeMs); });
      if (session.interrupted) return "stopped";
    }
    const changed = session.startedSignedIn === false && (session.flipped || signedIn === true);
    if (!changed && (signedIn === false || session.child && session.exitCode !== 0)) return "not-finished";
    // A reply proves access. Only a fresh, completed login can authorize the waiting send.
    if (!await realReply(session) || session.interrupted) return "not-finished";
    const fresh = leftClean && ((changed && signedIn === true) || session.renewed);
    if (fresh || (!session.scoped && session.replyProof)) await confirmSignedIn(session, fresh);
    return "signed-in";
  }

  function deadline(session, ms) {
    if (session.deadline) timers.clearTimeout(session.deadline);
    session.deadline = timers.setTimeout(() => session.interrupt("deadline"), ms);
  }

  async function resultOf(session, outcome) {
    if (outcome === "failed" || outcome === "timeout") return outcome;
    if (outcome === "stopped" || outcome === "handoff" || session.interrupted || quitting) return "stopped";
    sendTo(session.sender, LOCAL_ENGINE_LOGIN_CHANNELS.data, { id: session.id, finishing: true });
    // Bound even a stalled probe. A late answer must never start another check or a confirmation.
    session.cancelChecks = new AbortController();
    const cancelled = new Promise(resolve => {
      session.interrupt = reason => {
        session.interrupted = reason;
        session.cancelChecks.abort();
        resolve(reason === "deadline" ? "not-finished" : "stopped");
      };
    });
    deadline(session, limits.finishMs);
    try { return await Promise.race([checkLogin(session, outcome), cancelled]); }
    finally {
      session.interrupt = null;
      timers.clearTimeout(session.deadline);
      if (session.retryTimer) timers.clearTimeout(session.retryTimer);
    }
  }

  /** The one way out: end what runs, wait for a launch still on its way, settle the word, tell the window. */
  function finish(session, outcome) {
    if (outcome === "stopped") session.cancelled = true;
    if (session.ending) {
      if (outcome === "stopped" || outcome === "handoff") {
        session.interrupted = outcome;
        session.interrupt?.(outcome);
      }
      return session.ending;
    }
    session.ending = (async () => {
      session.over = true;
      for (const timer of [session.totalTimer, session.settleTimer]) if (timer) timers.clearTimeout(timer);
      if (session.watchTimer) timers.clearInterval(session.watchTimer);
      // The server has opened an attempt by the time this answers, and Cancel must reach it.
      if (session.reading && !session.recipe) session.recipe = (await session.reading).recipe ?? null;
      let stopped = await endChild(session);
      if (session.launching) { try { await session.launching; } catch { /* reported at the launch */ } }
      if (session.supervisor && outcome !== "exited") { try { await session.supervisor.stop(); } catch { stopped = false; } }
      const answer = stopped && await resultOf(session, outcome);
      const result = !stopped ? "failed" : session.interrupted && session.interrupted !== "deadline" ? "stopped" : answer;
      const left = session.cancelled ? null : result === "stopped" || outcome === "handoff" ? session : result === "failed" ? session.replaces : null;
      if (left !== session) session.sender?.removeListener?.("destroyed", session.destroyed);
      if (left) {
        // The other way did not start: the first sign-in is still the one to cancel, under the newest attempt the server knows.
        if (left !== session && session.recipe?.attempt) left.recipe = session.recipe;
        hold(left);
      } else if (!stopped || result === "stopped" || result === "timeout" || session.interrupted) await retire(session, session.cancelled === true);
      if (active === session) active = null;
      log(`engine-signin end kind=${session.kind ?? "none"} result=${result} engine=${session.recipe?.driverKind ?? "unknown"} exit=${session.exitCode ?? "none"} checks=${session.checks.join(",") || "none"}`);
      // A hand-off to Terminal carries on in the same dialog, so nothing closes there.
      if (session.started && outcome !== "handoff" && session.interrupted !== "handoff") sendTo(session.sender, LOCAL_ENGINE_LOGIN_CHANNELS.closed, {
        id: session.id, result,
        ...(result === "not-finished" && session.message ? { message: session.message } : {}),
        ...(result === "signed-in" && session.resumed ? { resumed: true } : {}),
        ...(result === "signed-in" && session.waiting > 0 ? { waiting: session.waiting } : {}),
        ...(result === "signed-in" && session.scoped && {
          freshLogin: session.resumable === true,
          ...(session.replyProof && { replyProof: session.replyProof }),
        }),
      });
      return result;
    })();
    return session.ending;
  }

  /** Progress only. A change from signed out to signed in shows Finishing; every other reading changes nothing. */
  async function watch(session) {
    if (session.over || session.flipped || session.probing || session.startedSignedIn !== false) return;
    session.probing = true;
    const { authenticated: signedIn, apiKeyConfigured } = await probe(session.instanceId);
    session.probing = false;
    if (session.over || signedIn !== true || apiKeyConfigured) return;
    session.flipped = true;
    if (session.watchTimer) { timers.clearInterval(session.watchTimer); session.watchTimer = null; }
    sendTo(session.sender, LOCAL_ENGINE_LOGIN_CHANNELS.data, { id: session.id, finishing: true });
    session.settleTimer = timers.setTimeout(() => { void finish(session, "settled"); }, limits.finishMs);
  }

  function spawnChild(session) {
    const { recipe } = session;
    let child;
    // The recipe's env is the whole environment: nothing of this process passes. The names it left out are named again as a belt.
    const env = { ...recipe.env };
    for (const name of recipe.unsetKeys ?? []) delete env[name];
    try { child = spawn(recipe.argv[0], [...recipe.argv.slice(1)], withHideInherit({ env, stdio: ["ignore", "ignore", "ignore"], windowsHide: true, shell: false, detached: process.platform !== "win32" })); }
    catch { return false; }
    session.child = child;
    child.on("error", () => {
      // A failed kill also emits error. Only close proves that a spawned process left.
      if (!child.pid) session.exited = true;
      if (!session.over) void finish(session, "failed");
    });
    child.once("close", (code) => {
      session.exited = true; session.exitCode = code;
      for (const done of session.onExit.splice(0)) done();
      void finish(session, "exited");
    });
    return true;
  }

  /** What the dialog names before anything starts. Starts nothing, holds nothing, and carries no argv or env to a window. */
  async function preview({ instanceId }) {
    if (typeof instanceId !== "string" || instanceId.length === 0 || instanceId.length > 180) return { ok: false, code: "bad-request", message: LOCAL_COPY.badRequest };
    const { recipe, code } = await readRecipe(instanceId);
    if (!recipe) return { ok: false, code, message: LOCAL_COPY.unreachable };
    return { ok: true, kind: recipe.kind, ...(recipe.driverKind && { driverKind: recipe.driverKind }), label: typeof recipe.label === "string" ? recipe.label : "", accountRoot: typeof recipe.accountRoot === "string" ? recipe.accountRoot : "",
      ...(typeof recipe.accountCommand === "string" ? { accountCommand: recipe.accountCommand } : {}) };
  }

  /** The press inside the dialog. @returns {{ ok: true, id } | { ok: false, code, message }} */
  async function start({ sender, instanceId, scoped }) {
    if (!sender || typeof sender.send !== "function" || typeof instanceId !== "string" || instanceId.length === 0 || instanceId.length > 180) return { ok: false, code: "bad-request", message: LOCAL_COPY.badRequest };
    if (quitting) return { ok: false, code: "closing", message: LOCAL_COPY.closing };
    if (active) return { ok: false, code: "busy", message: LOCAL_COPY.busy };
    // Registered before any await: a second start, a stop or a quit sees this at once.
    const session = newSession(newId(), instanceId, sender, "headless");
    session.scoped = scoped === true;
    own(session);
    const refuse = async (code, message) => { await finish(session, "failed"); return { ok: false, code, message }; };
    session.reading = readRecipe(instanceId, true);
    const { recipe, code } = await session.reading;
    if (!recipe) return refuse(code, LOCAL_COPY.unreachable);
    if (session.over) return refuse("not-open", LOCAL_COPY.notOpen);
    if (recipe.kind !== "headless") return refuse("start-failed", LOCAL_COPY.startFailed);
    session.recipe = recipe;
    const initial = await probe(instanceId);
    session.startedSignedIn = initial.authenticated;
    if (session.over) return refuse("not-open", LOCAL_COPY.notOpen);
    if (initial.apiKeyConfigured) return refuse("api-key-configured", LOCAL_COPY.apiKeyConfigured);
    if (platform === "linux" && !linuxBrowserAvailable(recipe.env)) return refuse("no-browser", LOCAL_COPY.noTerminal);
    if (!spawnChild(session)) return refuse("start-failed", LOCAL_COPY.startFailed);
    session.started = true;
    session.totalTimer = timers.setTimeout(() => { void finish(session, "timeout"); }, limits.totalMs);
    session.watchTimer = timers.setInterval(() => { void watch(session); }, limits.probeMs);
    log("engine-signin start kind=headless");
    return { ok: true, id: session.id };
  }

  async function stop({ sender, id, handoff }) {
    if (!handoff && handed.get(id)?.sender === sender) {
      await retire(release(id), true);
      return { ok: true };
    }
    const session = active && (active.id === id || active.replaces?.id === id) && active.sender === sender ? active : null;
    if (!session) return { ok: false, code: "not-open", message: LOCAL_COPY.notOpen };
    if (await finish(session, handoff ? "handoff" : "stopped") === "failed") return { ok: false, code: "stop-failed", message: LOCAL_COPY.busy };
    return { ok: true };
  }

  /** Terminal, for the same engine: a running sign-in is stopped and awaited first, so Codex cannot meet its own listener on 1455.
   * An ended sign-in holds nothing, so that path starts clean. */
  async function runTerminal({ sender, instanceId, scoped }) {
    if (quitting) return { ok: false, code: "closing", message: LOCAL_COPY.closing };
    if (typeof instanceId !== "string" || instanceId.length === 0 || instanceId.length > 180) return { ok: false, code: "bad-request", message: LOCAL_COPY.badRequest };
    if (active) {
      const same = active.instanceId === instanceId && active.child && (!sender || active.sender === sender);
      if (!same) return { ok: false, code: "busy", message: LOCAL_COPY.busy };
      const previous = active;
      if (await finish(previous, "handoff") === "failed") return { ok: false, code: "stop-failed", message: LOCAL_COPY.busy };
      if (previous.cancelled) return { ok: false, code: "not-open", message: LOCAL_COPY.notOpen };
    }
    if (active || quitting) return { ok: false, code: "busy", message: LOCAL_COPY.busy };
    const session = newSession(newId(), instanceId, sender, "terminal");
    session.scoped = scoped === true;
    own(session);
    session.reading = readRecipe(instanceId, true);
    const { recipe, code } = await session.reading;
    if (!recipe) { await finish(session, "failed"); return { ok: false, code, message: LOCAL_COPY.unreachable }; }
    if (recipe.argv.length === 0 || recipe.kind === "none") { await finish(session, "failed"); return { ok: false, code: "terminal-failed", message: LOCAL_COPY.terminalFailed }; }
    session.recipe = recipe;
    const initial = await probe(instanceId);
    session.startedSignedIn = initial.authenticated;
    if (session.over) { await session.ending; return { ok: false, code: "not-open", message: LOCAL_COPY.notOpen }; }
    if (initial.apiKeyConfigured) {
      await finish(session, "failed");
      return { ok: false, code: "api-key-configured", message: LOCAL_COPY.apiKeyConfigured };
    }
    // A device code works even when another program owns the browser callback port.
    const terminal = recipe.driverKind === "codex" && recipe.deviceAuth === true ? { ...recipe, argv: [...recipe.argv, "--device-auth"] } : recipe;
    // Quit and Cancel await this launch through finish, then stop what it opened.
    session.launching = (async () => launchTerminal(terminal))().catch(() => ({ ok: false, code: "failed" }));
    const launched = await session.launching;
    session.launching = null;
    if (launched?.ok) session.supervisor = launched.supervisor;
    if (!launched?.ok) {
      await finish(session, "failed");
      return launched?.code === "no-terminal" ? { ok: false, code: "no-terminal", message: LOCAL_COPY.noTerminal } : { ok: false, code: "terminal-failed", message: LOCAL_COPY.terminalFailed };
    }
    if (session.over) {
      // Quit during the launch: finish has stopped what opened.
      await session.ending;
      return { ok: false, code: "not-open", message: LOCAL_COPY.notOpen };
    }
    session.started = true;
    session.totalTimer = timers.setTimeout(() => { void finish(session, "timeout"); }, limits.totalMs);
    session.watchTimer = timers.setInterval(() => { if (!launched.supervisor.alive()) void finish(session, "exited"); }, limits.supervisorPollMs);
    return { ok: true, id: session.id };
  }

  const openTerminal = ({ sender, instanceId, scoped }) => sender ? runTerminal({ sender, instanceId, scoped }) : Promise.resolve({ ok: false, code: "bad-request", message: LOCAL_COPY.badRequest });

  /** engine:open-setup-terminal's sign-in path: runs the recipe by instance id. True only for a window the owner can see. */
  async function openRecipeTerminal({ instanceId }) {
    return (await runTerminal({ sender: null, instanceId })).ok === true;
  }

  /** Quit: refuse new starts, end what is open, and wait for it. */
  async function shutdown() {
    quitting = true;
    if (active) await finish(active, "stopped");
    await Promise.all([...handed.keys()].map(id => retire(release(id), true)));
    await Promise.allSettled(pending);
  }

  return { preview, start, stop, openTerminal, openRecipeTerminal, shutdown, isOpen: () => Boolean(active) };
}

/** Registers the channels through the owned-main gate, main frame only. Each handler takes only what the bridge names. */
export function registerLocalEngineLoginIpc({ ipcMain, runner }) {
  const str = (value, max = 200) => typeof value === "string" && value.length <= max ? value : "";
  const bad = { ok: false, code: "bad-request", message: LOCAL_COPY.badRequest };
  const mainFrame = (event) => !event.senderFrame || event.senderFrame === event.sender.mainFrame;
  const handle = (channel, fn) => ipcMain.handle(channel, (event, request) => mainFrame(event) && request && typeof request === "object" ? fn(event, request) : bad);
  handle(LOCAL_ENGINE_LOGIN_CHANNELS.preview, (_event, request) => runner.preview({ instanceId: str(request.instanceId, 180) }));
  handle(LOCAL_ENGINE_LOGIN_CHANNELS.start, (event, request) => runner.start({ sender: event.sender, instanceId: str(request.instanceId, 180), ...(request.scoped === true && { scoped: true }) }));
  handle(LOCAL_ENGINE_LOGIN_CHANNELS.stop, (event, request) => runner.stop({ sender: event.sender, id: str(request.id), ...(request.handoff === true && { handoff: true }) }));
  handle(LOCAL_ENGINE_LOGIN_CHANNELS.openTerminal, (event, request) => runner.openTerminal({ sender: event.sender, instanceId: str(request.instanceId, 180), ...(request.scoped === true && { scoped: true }) }));
}
