// Renderer bridge. contextIsolation stays on; the renderer only ever sees
// this narrow surface (window.muragebox), never Node or ipcRenderer itself.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// B6 (0.1.52 S1-T3): the bridge, and the desktop secret, belong to the one
// origin main created this window for; main hands it over as a launch argument
// (main-ipc-trust.mjs). A document on any other origin — a navigation main
// failed to stop, the startup error page, a window created without the
// argument — gets no bridge and never asks for the secret. Main still refuses
// every IPC that does not come from its own window's top frame on that origin.
// Sandboxed preloads cannot require sibling files, so the check is inline.
const RENDERER_ORIGIN_ARGUMENT = "--murage-renderer-origin=";

/** ipcRenderer.invoke for a call whose refusal a person reads verbatim.
 * Electron rejects with "Error invoking remote method '<channel>': Error:
 * <message>"; only <message> was ever meant to be shown. */
const IPC_WRAPPER = /^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/;
const ATTENTION_SESSION = /^[a-z0-9]{16,64}$/;
const ATTENTION_REFS_MAX = 288; // LEDGER_MAX = CAP_HOME + 32 (NOTIFY-EVERYWHERE-1019 S3R R4)
const ATTENTION_ICON_MAX = 65536; // a data:image/png of at most 64 KB; main checks the same bound
const attentionRef = (value) => typeof value === "string" && value.length > 0 && value.length <= 64;
const attentionGen = (value) => Number.isSafeInteger(value) && value >= 0;
const attentionText = (value, max) => typeof value === "string" && value.length <= max;
/** main -> window push: bounded, session-addressed, nothing else passes (S3R R3). */
const attentionMessage = (value) => {
  if (!value || typeof value !== "object" || typeof value.session !== "string" || !ATTENTION_SESSION.test(value.session)) return null;
  if (value.type === "show" && attentionRef(value.ref) && attentionGen(value.gen) && typeof value.previews === "boolean") return { type: "show", session: value.session, ref: value.ref, gen: value.gen, previews: value.previews };
  if (value.type === "close" && attentionRef(value.ref) && attentionGen(value.gen)) return { type: "close", session: value.session, ref: value.ref, gen: value.gen };
  if (value.type === "previews" && typeof value.previews === "boolean") return { type: "previews", session: value.session, previews: value.previews };
  return null;
};
/** window -> main: the new delivery shapes are checked here and again in main (S3R R3 bounds). Anything malformed never leaves the window. */
const attentionHello = (value) => (value && typeof value === "object" && typeof value.session === "string" && ATTENTION_SESSION.test(value.session) ? { session: value.session } : null);
const attentionPresent = (value) => {
  if (!value || typeof value !== "object" || typeof value.session !== "string" || !ATTENTION_SESSION.test(value.session) || !attentionRef(value.ref) || !attentionGen(value.gen)) return null;
  if (!attentionText(value.title, 256) || !attentionText(value.body, 1024)) return null;
  const out = { session: value.session, ref: value.ref, gen: value.gen, title: value.title, body: value.body };
  for (const field of ["botId", "threadId"]) if (value[field] !== undefined) { if (!attentionText(value[field], 512)) return null; out[field] = value[field]; }
  for (const field of ["privatePreview", "silent"]) if (value[field] !== undefined) { if (typeof value[field] !== "boolean") return null; out[field] = value[field]; }
  if (value.icon !== undefined) {
    if (typeof value.icon !== "string" || value.icon.length > ATTENTION_ICON_MAX || !value.icon.startsWith("data:image/png;base64,")) return null;
    out.icon = value.icon;
  }
  return out;
};
const attentionGone = (value) => (value && typeof value === "object" && typeof value.session === "string" && ATTENTION_SESSION.test(value.session) && attentionRef(value.ref) && attentionGen(value.gen) ? { session: value.session, ref: value.ref, gen: value.gen } : null);
const attentionFreed = (value) => {
  if (!value || typeof value !== "object" || typeof value.session !== "string" || !ATTENTION_SESSION.test(value.session) || !Array.isArray(value.refs) || value.refs.length > ATTENTION_REFS_MAX || !value.refs.every(attentionRef)) return null;
  return { session: value.session, refs: [...value.refs] };
};

function invokeShown(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    throw new Error(String(error?.message ?? error).replace(IPC_WRAPPER, ""));
  });
}

/** True only when main passed --murage-cloud=1 (installCloudHome ran, i.e. the Cloud flag is on). */
function cloudFlagOn() {
  try {
    return (process.argv ?? []).includes("--murage-cloud=1");
  } catch {
    return false;
  }
}

function bridgeOriginTrusted() {
  try {
    const argument = (process.argv ?? []).find(
      (value) => typeof value === "string" && value.startsWith(RENDERER_ORIGIN_ARGUMENT),
    );
    if (!argument) return false;
    const expected = new URL(argument.slice(RENDERER_ORIGIN_ARGUMENT.length)).origin;
    const current = globalThis.location?.origin;
    return expected !== "null" && typeof current === "string" && current === expected;
  } catch {
    return false;
  }
}

if (bridgeOriginTrusted()) exposeBridge();

function exposeBridge() {
// Sandboxed preloads receive Electron's restricted `require`, which cannot
// load sibling CommonJS files. Keep this tiny predicate inline here; main's
// privileged process uses the shared browser-platform helper.
const browserSurfaceSupported = process.platform === "darwin" || process.platform === "linux" || process.platform === "win32";
// Keep a sign-in intent until the Connect UI subscribes, as with the tray's Inbox intent.
let pendingCloudSignIn = null;
const cloudSignInListeners = new Set();
if (cloudFlagOn()) ipcRenderer.on("cloud-home:sign-in-requested", (_event, request) => {
  if (!request || typeof request.homeId !== "string" || typeof request.engine !== "string" || (request.bot !== undefined && typeof request.bot !== "string")) return;
  // S2: an engine's own sign-in (from the Cloud window's setup card) names no bot.
  const checked = { homeId: request.homeId, ...(typeof request.bot === "string" ? { bot: request.bot } : {}), engine: request.engine };
  if (!cloudSignInListeners.size) pendingCloudSignIn = checked;
  for (const listener of cloudSignInListeners) listener(checked);
});
let pendingStartupInbox=false;
const startupInboxListeners=new Set();
ipcRenderer.on("startup-background:open-inbox",()=>{
  if(!startupInboxListeners.size)pendingStartupInbox=true;
  for(const listener of startupInboxListeners)listener();
});

// Menu bar / tray menu: open an approval card, a running conversation or a
// bot's composer. Buffered like the Inbox intent, because the click can land
// before the renderer has mounted its listener.
let pendingTrayTarget=null;
const trayListeners=new Set();
ipcRenderer.on("tray:open",(_event,target)=>{
  if(!target||typeof target!=="object")return;
  if(!trayListeners.size){pendingTrayTarget=target;return;}
  for(const listener of trayListeners)listener(target);
});

// Main probes after a navigation that never committed; one reply proves this renderer is alive (app-readiness.mjs).
ipcRenderer.on("app-readiness:probe", (_event, t) => { if (Number.isInteger(t)) ipcRenderer.send("app-readiness:alive", t); });

let askWindowClose;
ipcRenderer.on("desktop:settings-close", (event, keepSettings) => {
  const port = event.ports?.[0];
  if (!port) return;
  const confirm = () => { port.postMessage(null); port.close(); };
  if (!askWindowClose) { confirm(); return; }
  // The Settings confirmation can wait for a person, including in a synchronous dialog.
  if (keepSettings !== true) port.postMessage("stay");
  askWindowClose(confirm, keepSettings === true);
});

let pendingPackageInstallUrl = null;
const packageInstallListeners = new Set();
ipcRenderer.on("package:install", (_event, url) => {
  if (typeof url !== "string") return;
  pendingPackageInstallUrl = url;
  for (const listener of packageInstallListeners) listener(url);
});

/** This launch's desktop secret, read once while the page is still loading.
 *
 * The harness treats a request as the local desktop app only when it carries
 * this (server/sse-visibility.ts). Reading it synchronously here means the
 * renderer's very first hydration fetch and its first EventSource already
 * hold it, with no window in which the app looks like a paired phone to its
 * own harness.
 *
 * "" in development: nothing forked the harness, so main was never sent one
 * and the dev renderer asks the harness over loopback instead. */
const desktopSurfaceSecret = (() => {
  try {
    const value = ipcRenderer.sendSync("desktop:surface-secret");
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
})();

/** The launch id this launch's engine puts in every answer (x-murage-launch):
 * the renderer treats a responder without it as "Murage is reconnecting", never
 * as an answer (src/lib/live-events.ts responderIsOurs). "" when main has none. */
const serverLaunch = (() => {
  try {
    const value = ipcRenderer.sendSync("desktop:server-launch");
    if (value?.development === true) return undefined;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
})();

// A pop-out must be registered in main before it receives even the bridge.
// Keep the main-window development fallback unchanged.
if (new URL(globalThis.location?.search || "/", globalThis.location.origin).searchParams.get("surface") === "browser-popout" && !desktopSurfaceSecret) return;
contextBridge.exposeInMainWorld("muragebox", {
  /** Host platform ("darwin" | "win32" | "linux") — for platform-aware UI. */
  platform: process.platform,
  /** CPU architecture ("arm64" | "x64"), for the version line a support message carries. */
  arch: process.arch,
  /** True in the Mac App Store and Windows Store builds (main passes --murage-store=1): outbound asks stay hidden there. */
  storeBuild: (() => { try { return (process.argv ?? []).includes("--murage-store=1"); } catch { return false; } })(),
  backup: {
    status: () => ipcRenderer.invoke("backup-mode:status"),
    restart: () => ipcRenderer.invoke("backup-mode:restart"),
    createRecoveryKey: () => ipcRenderer.invoke("backup-mode:create-recovery-key"),
    saveRecoveryKeyCopy: () => ipcRenderer.invoke("backup-mode:save-recovery-key-copy"),
    recoveryKeyCloudNotice: () => ipcRenderer.invoke("backup-mode:recovery-key-cloud-notice"),
    moveRecoveryKey: () => ipcRenderer.invoke("backup-mode:move-recovery-key"),
    keepRecoveryKeyHere: () => ipcRenderer.invoke("backup-mode:keep-recovery-key"),
  },
  backupSchedule: {
    onFirstNotice: cb => {
      const listener = (_event, message) => cb(message);
      ipcRenderer.on("backup-schedule:first", listener);
      return () => ipcRenderer.removeListener("backup-schedule:first", listener);
    },
    deferFirst: id => ipcRenderer.invoke("backup-schedule:defer-first", id),
    status: () => ipcRenderer.invoke("backup-schedule:status"),
    selectReferences: () => ipcRenderer.invoke("backup-schedule:select"),
    setUp: (options) => options === undefined ? ipcRenderer.invoke("backup-schedule:set-up") : ipcRenderer.invoke("backup-schedule:set-up", options),
    configure: (revision, choices, changeId) => changeId === undefined ? ipcRenderer.invoke("backup-schedule:configure", revision, choices) : ipcRenderer.invoke("backup-schedule:configure", revision, choices, changeId),
    changes: (afterRevision) => ipcRenderer.invoke("backup-schedule:changes", afterRevision),
    runNow: (revision) => ipcRenderer.invoke("backup-schedule:run-now", revision),
    clearReview: (revision) => ipcRenderer.invoke("backup-schedule:clear-review", revision),
    finishFirstRun: (choice) => ipcRenderer.invoke("backup-schedule:finish-first-run", choice),
  },
  backupClosed: {
    status: () => ipcRenderer.invoke("backup-closed:status"),
    stage: () => ipcRenderer.invoke("backup-closed:stage"),
    install: () => ipcRenderer.invoke("backup-closed:install"),
    disable: () => ipcRenderer.invoke("backup-closed:disable"),
    applyDefault: (revision) => ipcRenderer.invoke("backup-closed:applyDefault", revision),
    undoDefault: (revision) => ipcRenderer.invoke("backup-closed:undoDefault", revision),
  },
  backupRemote: {
    status: () => ipcRenderer.invoke("backup-remote:status"),
    save: (revision, input) => ipcRenderer.invoke("backup-remote:save", revision, input),
    testConnection: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:testConnection", remoteRef, revision),
    trustServer: (remoteRef, revision, fingerprint) => ipcRenderer.invoke("backup-remote:trustServer", remoteRef, revision, fingerprint),
    remove: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:remove", remoteRef, revision),
    createRepositoryPassword: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:createRepositoryPassword", remoteRef, revision),
    saveRepositoryPasswordCopy: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:saveRepositoryPasswordCopy", remoteRef, revision),
    selectRepositoryPassword: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:selectRepositoryPassword", remoteRef, revision),
    connect: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:connect", remoteRef, revision),
    uploadLatest: (remoteRef, revision, jobId) => ipcRenderer.invoke("backup-remote:uploadLatest", remoteRef, revision, jobId),
    setAutomaticUpload: (remoteRef, revision, enabled) => ipcRenderer.invoke("backup-remote:setAutomaticUpload", remoteRef, revision, enabled),
    reconcileLatest: (remoteRef, revision, jobId) => ipcRenderer.invoke("backup-remote:reconcileLatest", remoteRef, revision, jobId),
    listBackups: (remoteRef, revision) => ipcRenderer.invoke("backup-remote:listBackups", remoteRef, revision),
    downloadBackup: (remoteRef, revision, snapshotId) => ipcRenderer.invoke("backup-remote:downloadBackup", remoteRef, revision, snapshotId),
    onDownloadPhase: listener => {
      const forward = (_event, phase) => { if (phase === "choosing" || phase === "downloading") listener(phase); };
      ipcRenderer.on("backup-remote:download-phase", forward);
      return () => ipcRenderer.removeListener("backup-remote:download-phase", forward);
    },
    saveMaintenanceCredentials: (remoteRef, revision, credentials) => ipcRenderer.invoke("backup-remote:saveMaintenanceCredentials", remoteRef, revision, credentials),
    previewRetention: (remoteRef, revision, policy) => ipcRenderer.invoke("backup-remote:previewRetention", remoteRef, revision, policy),
    applyRetention: (remoteRef, revision, policy, previewId) => ipcRenderer.invoke("backup-remote:applyRetention", remoteRef, revision, policy, previewId),
    clearRetentionReview: (remoteRef, revision, previewId) => ipcRenderer.invoke("backup-remote:clearRetentionReview", remoteRef, revision, previewId),
  },
  /** NOTIFY-EVERYWHERE-1019 S3: events and what is on screen go to main's router by routing ids only; main answers with a ref to show. */
  attention: {
    hello: payload => { const checked = attentionHello(payload); return checked ? ipcRenderer.invoke("attention:hello", checked) : Promise.resolve({ ok: false }); },
    offer: payload => ipcRenderer.invoke("attention:offer", payload),
    visible: payload => ipcRenderer.invoke("attention:visible", payload),
    present: payload => { const checked = attentionPresent(payload); return checked ? ipcRenderer.invoke("attention:present", checked) : Promise.resolve({ ok: false }); },
    gone: payload => { const checked = attentionGone(payload); return checked ? ipcRenderer.invoke("attention:gone", checked) : Promise.resolve({ ok: false }); },
    freed: payload => { const checked = attentionFreed(payload); if (checked) ipcRenderer.send("attention:freed", checked); },
    onShow: cb => {
      const handler = (_event, value) => { const checked = attentionMessage(value); if (checked) cb(checked); };
      ipcRenderer.on("attention:show", handler);
      return () => ipcRenderer.removeListener("attention:show", handler);
    },
  },
  approvalNotifications: {
    show: payload => ipcRenderer.invoke("approval-notification:show", payload),
    onOpen: cb => {
      const handler = (_event, target) => cb(target);
      ipcRenderer.on("approval-notification:open", handler);
      return () => ipcRenderer.removeListener("approval-notification:open", handler);
    },
  },
  /** B3 WP4: the pairing UI's bridge (local window only). Present ONLY when main started this window with the Cloud flag on
   * (--murage-cloud=1); with the flag off the bridge has exactly the train's members. */
  ...(cloudFlagOn() ? {
  cloudHome: {
    state: () => invokeShown("cloud-home:state"),
    listHomes: () => invokeShown("cloud-home:list-homes"),
    ...(process.argv.includes("--murage-desktop-grants=1") ? { ownedSpend: homeId => invokeShown("cloud-home:owned-spend", homeId) } : {}),
    listBots: homeId => invokeShown("cloud-home:list-bots", homeId),
    listEngines: homeId => invokeShown("cloud-home:list-engines", homeId),
    /** BUYCONNECT: "buy" (Get Murage Cloud) or "cloud" (Connect my Cloud); nothing for the plain Connect. */
    joinWaitlist: email => invokeShown("cloud-home:join-waitlist", email),
    connectStart: via => invokeShown("cloud-home:connect-start", ...(via === "buy" || via === "cloud" ? [via] : [])),
    connectCancel: (op) => invokeShown("cloud-home:connect-cancel", op),
    /** "Use copied link": no arguments. Main reads the clipboard itself; the link never passes through this window. */
    connectPaste: () => invokeShown("cloud-home:connect-paste"),
    connectStatus: () => invokeShown("cloud-home:connect-status"),
    disconnect: (homeId, deviceId) => invokeShown("cloud-home:disconnect", homeId, deviceId),
    lendState: () => invokeShown("lent-computer:state"),
    lendOpenApproval: () => invokeShown("lent-computer:open-approval"),
    open: (homeId, reconnecting) => invokeShown("cloud-home:open", homeId, ...(reconnecting === true ? [true] : [])),
    /** Main tells the window when Cloud goes live (or stops being), so the entry appears without a restart. */
    onLive: cb => { const handler = (_event, state) => cb(state?.live === true); ipcRenderer.on("cloud-home:live", handler); return () => ipcRenderer.removeListener("cloud-home:live", handler); },
    /** main -> this window: open a Cloud bot's existing Connect sign-in. Buffered until React subscribes. */
    onSignInRequested: cb => {
      cloudSignInListeners.add(cb);
      if (pendingCloudSignIn) { const request = pendingCloudSignIn; pendingCloudSignIn = null; cb(request); }
      return () => cloudSignInListeners.delete(cb);
    },
    /** main -> this window: this computer was disconnected from its Cloud home; show the Connect panel. */
    onShowConnect: cb => {
      const handler = () => cb();
      ipcRenderer.on("cloud-home:show-connect", handler);
      return () => ipcRenderer.removeListener("cloud-home:show-connect", handler);
    },
    /** main -> this window: main handled a Cloud link. The kind (and an open-cloud home id) only, never the link itself. */
    onLinkEvent: cb => {
      const handler = (_event, event) => cb({ kind: String(event?.kind ?? ""), ...(typeof event?.homeId === "string" ? { homeId: event.homeId } : {}) });
      ipcRenderer.on("cloud-home:link-event", handler);
      return () => ipcRenderer.removeListener("cloud-home:link-event", handler);
    },
  },
  } : {}),
  notifySurfaces: {
    get:()=>ipcRenderer.invoke("notify-surfaces:get"),
    set:(key,value)=>ipcRenderer.invoke("notify-surfaces:set",key,value),
    reset:()=>ipcRenderer.invoke("notify-surfaces:reset"),
    capabilities:()=>ipcRenderer.invoke("notify-surfaces:capabilities"),
    ensurePermission:()=>ipcRenderer.invoke("notify-surfaces:ensure-permission"),
  },
  startup: {
    status:()=>ipcRenderer.invoke("startup-background:status"),
    update:patch=>ipcRenderer.invoke("startup-background:update",patch),
    onChange:cb=>{const handler=(_event,state)=>cb(state);ipcRenderer.on("startup-background:changed",handler);return()=>ipcRenderer.removeListener("startup-background:changed",handler);},
    onOpenInbox:cb=>{startupInboxListeners.add(cb);if(pendingStartupInbox){pendingStartupInbox=false;queueMicrotask(cb);}return()=>startupInboxListeners.delete(cb);},
    pendingWhatsNew:()=>ipcRenderer.invoke("startup:pending-whats-new"),
    ackWhatsNew:()=>ipcRenderer.invoke("startup:ack-whats-new"),
    onWhatsNew:cb=>{const handler=()=>cb();ipcRenderer.on("startup:whats-new",handler);return()=>ipcRenderer.removeListener("startup:whats-new",handler);},
  },
  startupPicture: {
    save:payload=>ipcRenderer.invoke("startup-picture:save",payload),
    sessionTip:()=>ipcRenderer.invoke("startup-picture:session-tip"),
  },
  tray: {
    onOpen:cb=>{trayListeners.add(cb);if(pendingTrayTarget){const target=pendingTrayTarget;pendingTrayTarget=null;queueMicrotask(()=>cb(target));}return()=>trayListeners.delete(cb);},
  },
  /** Proof, to this launch's harness, that this really is the renderer. */
  desktopSurfaceSecret,
  // Only development runs without a forked engine. An empty packaged launch must block answers.
  ...(serverLaunch === undefined ? {} : {
    serverLaunch,
    postQuestion: (path, body) => ipcRenderer.invoke("desktop:post-question", serverLaunch, path, body),
  }),
  /** The chat on screen, so a window that follows a restarted engine reopens it. */
  reportCallActive: (active) => ipcRenderer.send("desktop:call-active", active),
  reportOpenChat: (threadId) => ipcRenderer.send("desktop:open-chat", threadId),
  getCapabilities: () => ipcRenderer.invoke("desktop:capabilities"),
  onCapabilitiesChanged: (cb) => {
    const handler = (_event, capabilities) => cb(capabilities);
    ipcRenderer.on("desktop:capabilities-changed", handler);
    return () => ipcRenderer.removeListener("desktop:capabilities-changed", handler);
  },
  onWindowChromeChanged: (cb) => {
    const handler = (_event, chrome) => cb(chrome);
    ipcRenderer.on("desktop:window-chrome", handler);
    return () => ipcRenderer.removeListener("desktop:window-chrome", handler);
  },
  onWindowCloseRequested: (ask) => {
    askWindowClose = ask;
    return () => { if (askWindowClose === ask) askWindowClose = undefined; };
  },
  /**
   * WHETHER THE ENGINE IS ALIVE, AND WHETHER IT IS COMING BACK.
   *
   * A dead server is indistinguishable, from inside the app, from a dozen
   * broken features: bots stop mid-turn, memory stops answering, tools go
   * quiet, the browser reports itself unavailable and a new message cannot be
   * queued. On 2026-09-22 the owner and his Chief of Staff spent an hour
   * diagnosing nine separate subsystems. There was one fault, and the window
   * looked perfectly healthy throughout.
   *
   * `state` is "running", "restarting" or "failed". The renderer's job is to
   * say which, so this can never again be mistaken for nine bugs.
   */
  onServerLifecycle: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on("server-lifecycle:state", handler);
    return () => ipcRenderer.removeListener("server-lifecycle:state", handler);
  },
  /** The companion sidecar: the one part of this app that listens off the
   * machine, so it runs as its own process and is off until switched on.
   * Every call answers with the whole state, so the panel never has to
   * stitch two round-trips together. */
  companion: {
    state: () => ipcRenderer.invoke("companion:state"),
    start: () => ipcRenderer.invoke("companion:start"),
    stop: () => ipcRenderer.invoke("companion:stop"),
    keepAwake: (enabled) => ipcRenderer.invoke("companion:keep-awake", enabled),
    lanPairing: (enabled) => ipcRenderer.invoke("companion:lan-pairing", enabled),
    refreshTailscale: () => ipcRenderer.invoke("companion:refresh-tailscale"),
    // One switch: `tailscale serve` in front of the browser door, and the door
    // bound to loopback where serve connects. The renderer asks for a state,
    // never for a command — every decision about what that costs stays in the
    // main process.
    remoteAccess: (enabled) => ipcRenderer.invoke("companion:remote-access", enabled),
    pairing: (open, expectedToken) => ipcRenderer.invoke("companion:pairing", open, expectedToken),
    cloudDesktop: (deviceId, allowed) => ipcRenderer.invoke("companion:cloud-desktop", deviceId, allowed),
    revoke: (deviceId) => ipcRenderer.invoke("companion:revoke", deviceId),
    removalStatus: (deviceId) => ipcRenderer.invoke("companion:removal-status", deviceId),
    shareAsk: (deviceId, allowed) => ipcRenderer.invoke("companion:share-ask", deviceId, allowed),
  },
  /** Optional account-backed HTTPS access for Companion. Secrets stay in the
   * main process; the renderer sees only status and narrow user actions. */
  companionAccount: {
    state: () => ipcRenderer.invoke("companion-account:state"),
    requestCode: (email) => ipcRenderer.invoke("companion-account:request-code", email),
    verifyCode: (email, code) => ipcRenderer.invoke("companion-account:verify-code", email, code),
    retry: () => ipcRenderer.invoke("companion-account:retry"),
    signOut: () => ipcRenderer.invoke("companion-account:sign-out"),
    computers: () => ipcRenderer.invoke("companion-account:computers"),
    removeComputer: (id) => ipcRenderer.invoke("companion-account:remove-computer", id),
  },
  localControl: {
    status: () => ipcRenderer.invoke("cua:linux-status"),
    enable: () => ipcRenderer.invoke("cua:linux-enable"),
    disable: () => ipcRenderer.invoke("cua:linux-disable"),
    retry: (options) => ipcRenderer.invoke("cua:linux-retry", options),
  },
  /** Arms exactly one display-media request from the current renderer frame. */
  beginScreenPreviewIntent: () => ipcRenderer.sendSync("screen:preview-intent"),
  /** Write text to the system clipboard from the desktop process (write-only; main caps it at 1 MB). */
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),
  /** One frame of this computer's screen as a data: URL when supported. */
  screenFrame: () => ipcRenderer.invoke("screen:frame"),
  /** Physical USB Android devices. Network ADB is deliberately excluded. */
  androidDevice: {
    status: () => ipcRenderer.invoke("android-device:status"),
    frame: (serial) => ipcRenderer.invoke("android-device:frame", serial),
    input: (serial, payload) =>
      ipcRenderer.invoke("android-device:input", serial, payload).then(() => undefined),
  },
  speechStart: (options) => ipcRenderer.invoke("speech:start", options),
  speechStop: (token) => ipcRenderer.invoke("speech:stop", token),
  speechFinish: (token) => ipcRenderer.invoke("speech:finish", token),
  /** Call mode: 16 kHz mono s16le from the echo-cancelled microphone. */
  speechFeed: (bytes) => ipcRenderer.send("speech:pcm", bytes),
  // Calls and push-to-talk listen here and never see composer dictation
  // events, which carry a `session` token.
  onSpeechTranscript: (cb) => {
    const handler = (_event, line) => { if (!(line && line.session !== undefined)) cb(line); };
    ipcRenderer.on("speech:transcript", handler);
    return () => ipcRenderer.removeListener("speech:transcript", handler);
  },
  onSpeechEnd: (cb) => {
    const handler = (_event, info) => { if (!(info && info.session !== undefined)) cb(info); };
    ipcRenderer.on("speech:end", handler);
    return () => ipcRenderer.removeListener("speech:end", handler);
  },
  // Composer dictation: only events that carry a `session` token.
  onDictationTranscript: (cb) => {
    const handler = (_event, line) => { if (line && line.session !== undefined) cb(line); };
    ipcRenderer.on("speech:transcript", handler);
    return () => ipcRenderer.removeListener("speech:transcript", handler);
  },
  onDictationEnd: (cb) => {
    const handler = (_event, info) => { if (info && info.session !== undefined) cb(info); };
    ipcRenderer.on("speech:end", handler);
    return () => ipcRenderer.removeListener("speech:end", handler);
  },
  /** A local-first demonstration recorder. Global events stay in main; the
   * renderer receives only the privacy-filtered event stream. */
  skillRecorder: {
    permissions: () => ipcRenderer.invoke("skill-recorder:permissions"),
    start: () => ipcRenderer.invoke("skill-recorder:start"),
    stop: (reason) => ipcRenderer.invoke("skill-recorder:stop", reason),
    save: (payload) => ipcRenderer.invoke("skill-recorder:save", payload),
    onEvent: (cb) => {
      const handler = (_event, value) => cb(value);
      ipcRenderer.on("skill-recorder:event", handler);
      return () => ipcRenderer.removeListener("skill-recorder:event", handler);
    },
    onEnd: (cb) => {
      const handler = (_event, value) => cb(value);
      ipcRenderer.on("skill-recorder:end", handler);
      return () => ipcRenderer.removeListener("skill-recorder:end", handler);
    },
  },
  // Shown verbatim by the Skill recorder and Transcription settings: without
  // the strip a refusal read "Error invoking remote method
  // 'assemblyai:streaming-token': Error: …".
  transcription: {
    status: () => invokeShown("assemblyai:status"),
    setKey: (value) => invokeShown("assemblyai:set-key", value),
    streamingToken: () => invokeShown("assemblyai:streaming-token"),
  },
  /** Absolute path of a dropped File — Electron 32 removed File.path, and
   * only the preload can ask. "" when the drag carried no file on disk. */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  /** {mic} TCC status strings: granted|denied|not-determined|unknown.
   * No screen field — macOS 15+ caches that status per-process, so any
   * value here would lie for the whole session after a grant. */
  permStatus: () => ipcRenderer.invoke("perm:status"),
  /** Triggers the macOS microphone prompt; resolves true when granted. */
  permRequestMic: () => ipcRenderer.invoke("perm:request-mic"),
  /** Opens System Settings on the given privacy pane: mic|screen|speech. */
  permOpenSettings: (pane) => ipcRenderer.invoke("perm:open-settings", pane),

  /** Copies an engine install command and opens a blank terminal. Resolves
   * false if no terminal could be launched; the clipboard still has it. */
  openInstallTerminal: (command) => ipcRenderer.invoke("engine:open-terminal", command),
  openEngineSetupTerminal: (input) => ipcRenderer.invoke("engine:open-setup-terminal", input),
  /** Open a web link in the default browser. Unlike renderer window.open,
   * this remains reliable after an asynchronous API request. */
  openExternal: (url) => ipcRenderer.invoke("desktop:open-external", url),
  /** The terms screen's Quit: closes the whole app (main window only). */
  quit: () => ipcRenderer.invoke("desktop:quit"),
  /** Tell the window which skin the page wears, so the native chrome the
   * renderer cannot paint (the Windows caption-button overlay) matches. */
  applySkin: (skin) => ipcRenderer.invoke("desktop:skin", skin),
  /** A reviewed BotMRR package opened through murage://install. */
  onPackageInstall: (cb) => {
    packageInstallListeners.add(cb);
    if (pendingPackageInstallUrl) cb(pendingPackageInstallUrl);
    return () => packageInstallListeners.delete(cb);
  },
  /** Mirrors durable unread state into the native Dock/taskbar badge. */
  setUnreadCount: (count) => ipcRenderer.send("desktop:unread-count", count),
  /** A separate live view; window lifetime never changes browser control. */
  browserPopout: {
    open: (botId) => ipcRenderer.invoke("browser-popout:open", botId),
    close: (botId) => ipcRenderer.invoke("browser-popout:close", botId),
    currentState: () => ipcRenderer.invoke("browser-popout:state-now"),
    onState: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on("browser-popout:state", handler);
      return () => ipcRenderer.removeListener("browser-popout:state", handler);
    },
  },
  /** Live VNC/noVNC in a sandboxed window owned by the app window. */
  desktopViewer: {
    open: (url, title, contextId) => ipcRenderer.invoke("desktop-viewer:open", url, title, contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-viewer:close", contextId),
    currentState: () => ipcRenderer.invoke("desktop-viewer:state-now"),
    onState: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on("desktop-viewer:state", handler);
      return () => ipcRenderer.removeListener("desktop-viewer:state", handler);
    },
  },
  /** Two sandboxed Local VM viewers embedded in the owning app window. */
  desktopWorkspace: {
    open: (input) => ipcRenderer.invoke("desktop-workspace:open", input),
    layout: (items) => ipcRenderer.invoke("desktop-workspace:layout", items),
    setInteractive: (contextId) => ipcRenderer.invoke("desktop-workspace:set-interactive", contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-workspace:close", contextId),
    onState: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on("desktop-workspace:state", handler);
      return () => ipcRenderer.removeListener("desktop-workspace:state", handler);
    },
  },
  /** The built-in browser: a native page view per bot that the Browser tab
   * positions over its own rectangle. Bots drive it through their tools; the
   * person drives it by clicking into the view. */
  browser: browserSurfaceSupported ? {
    available: () => ipcRenderer.invoke("browser:available"),
    state: (botId) => ipcRenderer.invoke("browser:state", botId),
    layout: (botId, bounds, profile, mode, layoutOwner) =>
      ipcRenderer.invoke("browser:layout", botId, bounds, profile, mode, layoutOwner),
    navigate: (botId, url, profile) => ipcRenderer.invoke("browser:navigate", botId, url, profile),
    back: (botId, profile) => ipcRenderer.invoke("browser:back", botId, profile),
    forward: (botId, profile) => ipcRenderer.invoke("browser:forward", botId, profile),
    reload: (botId, profile) => ipcRenderer.invoke("browser:reload", botId, profile),
    setHumanControl: (botId, held, profile) => ipcRenderer.invoke("browser:set-human-control", botId, held, profile),
    /** Wipe a named profile's logins, storage and cache after it is deleted. */
    forgetProfile: (partitionId) => ipcRenderer.invoke("browser:forget-profile", partitionId),
    close: (botId) => ipcRenderer.invoke("browser:close", botId),
    onState: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on("browser:state", handler);
      return () => ipcRenderer.removeListener("browser:state", handler);
    },
    onUserInteraction: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on("browser:user-interaction", handler);
      return () => ipcRenderer.removeListener("browser:user-interaction", handler);
    },
  } : undefined,
  /** A yes-or-no question anchored to the Murage window; true only when the
   * person picks the action button (confirmLabel, else OK). */
  confirm: (message, confirmLabel) => ipcRenderer.invoke("dialog:confirm", message, confirmLabel),
  /** Native folder picker for a bot's working folder; null when cancelled. */
  pickFolder: (current) => ipcRenderer.invoke("desktop:pick-folder", current),
  /** Writes the redacted diagnostics report to a user-chosen file; resolves
   * the path, or null when the save dialog was cancelled. */
  /** Opens this computer's server.log (the "Murage has stopped" banner's Open log). */
  openServerLog: () => ipcRenderer.invoke("desktop:open-server-log"),
  exportDiagnostics: (selection) => selection === undefined ? ipcRenderer.invoke("desktop:export-diagnostics") : ipcRenderer.invoke("desktop:export-diagnostics", selection),
  artifactAction: (id, action) => ipcRenderer.invoke("desktop:artifact-action", id, action),
  revealWorkspace: (botId, threadId) => ipcRenderer.invoke("desktop:reveal-workspace", botId, threadId),
  /** Open or reveal one live workspace file. The renderer names the
   * conversation and a relative path only; the main process resolves and
   * revalidates the real path (F4-T5). The refusal text is shown verbatim, so
   * strip the wrapper ipcRenderer adds around a main-process throw. */
  workspaceFileAction: (scope, relativePath, action) =>
    invokeShown("desktop:workspace-file-action", scope, relativePath, action),
  /** Ask where to save a bot-created file (inside ~/.murage), copy it
   * there and reveal it. Returns the chosen path, or null if the user
   * cancelled the dialog. The chat bubble shows the
   * rejection text verbatim, so strip the "Error invoking remote method"
   * wrapper ipcRenderer adds around a main-process throw. */
  saveFile: (filePath) => invokeShown("desktop:save-file", filePath),
  /** Store a provider credential with OS-backed encryption. */
  mutateProviderConnection: (input) => ipcRenderer.invoke("model-provider:mutate", input),
  mutateFluxConnection: (input) => ipcRenderer.invoke("flux-connection:mutate", input),
  /** Restart Murage after a Flux key change, so running engines pick up the saved key. */
  restartForFluxKey: () => ipcRenderer.invoke("flux-connection:restart-app"),
  /** One-click Flux sign-in (PKCE in the main process). Resolves { ok, status } or { ok:false, code, message }; never carries the key. */
  fluxSignin: {
    start: (input) => ipcRenderer.invoke("flux-signin:start", input),
    cancel: () => ipcRenderer.invoke("flux-signin:cancel"),
  },
  /** Bot email: the email:owner sign-in on the owner act of turning email on. Resolves { ok } or { ok:false, code, message }; never a token. */
  emailOwnerSignin: {
    start: () => ipcRenderer.invoke("email-owner-signin:start"),
    cancel: () => ipcRenderer.invoke("email-owner-signin:cancel"),
  },
  /** Phone calls: the Settings key box. Save sends the key to main once; nothing ever reads it back. Resolves { ok } or { ok:false, code, message }. */
  phoneKey: {
    save: (key) => ipcRenderer.invoke("phone-key:save", { key }),
    remove: () => ipcRenderer.invoke("phone-key:remove"),
  },
  /** Plan sign-in (ChatGPT, Grok). Results and status never carry a token. */
  modelSignIn: {
    status: () => ipcRenderer.invoke("model-signin:status"),
    start: (provider) => ipcRenderer.invoke("model-signin:start", provider),
    startDevice: (provider) => ipcRenderer.invoke("model-signin:start-device", provider),
    cancel: (provider) => ipcRenderer.invoke("model-signin:cancel", provider),
    submitCode: (provider, code) => ipcRenderer.invoke("model-signin:submit-code", provider, code),
    signOut: (provider) => ipcRenderer.invoke("model-signin:sign-out", provider),
  },
  /** Engine sign-in on this computer (1.0.14). Main runs the engine's own login; this carries an instance id, progress and the final word, never output, a link or a code. */
  localEngineLogin: {
    preview: (request) => ipcRenderer.invoke("local-engine-login:preview", request),
    start: (request) => ipcRenderer.invoke("local-engine-login:start", request),
    stop: (request) => ipcRenderer.invoke("local-engine-login:stop", request),
    openTerminal: (request) => ipcRenderer.invoke("local-engine-login:open-terminal", request),
    onData: (listener) => {
      const handler = (_event, payload) => { if (payload && typeof payload === "object") listener(payload); };
      ipcRenderer.on("local-engine-login:data", handler);
      return () => ipcRenderer.removeListener("local-engine-login:data", handler);
    },
    onClosed: (listener) => {
      const handler = (_event, payload) => { if (payload && typeof payload === "object") listener(payload); };
      ipcRenderer.on("local-engine-login:closed", handler);
      return () => ipcRenderer.removeListener("local-engine-login:closed", handler);
    },
  },
  /** Cloud home engine sign-in terminal (B3 WP5). Main holds the token and step-up; this carries terminal bytes and the owner's pasted code only. */
  ...(cloudFlagOn() ? {
  cloudEngineLogin: {
    start: (request) => ipcRenderer.invoke("cloud-home:engine-login:start", request),
    input: (request) => ipcRenderer.invoke("cloud-home:engine-login:input", request),
    stop: (request) => ipcRenderer.invoke("cloud-home:engine-login:stop", request),
    openLink: (request) => ipcRenderer.invoke("cloud-home:engine-login:open-link", request),
    onData: (listener) => {
      const handler = (_event, payload) => { if (payload && typeof payload === "object") listener(payload); };
      ipcRenderer.on("cloud-home:engine-login:data", handler);
      return () => ipcRenderer.removeListener("cloud-home:engine-login:data", handler);
    },
    onClosed: (listener) => {
      const handler = (_event, payload) => { if (payload && typeof payload === "object") listener(payload); };
      ipcRenderer.on("cloud-home:engine-login:closed", handler);
      return () => ipcRenderer.removeListener("cloud-home:engine-login:closed", handler);
    },
  },
  } : {}),
  /** The owner's own MCP servers (MCP-LINK T11): keys, links, env values and
   * sign-in go to the main process, which keeps them encrypted. Nothing here
   * ever returns a value. */
  mcpServers: {
    mode: () => ipcRenderer.invoke("mcp-servers:mode"),
    saveSecrets: (name, input) => ipcRenderer.invoke("mcp-servers:save-secrets", name, input),
    signIn: (name) => ipcRenderer.invoke("mcp-servers:sign-in", name),
    useOwnApp: (name, input) => ipcRenderer.invoke("mcp-servers:use-own-app", name, input),
    cancelSignIn: (name) => ipcRenderer.invoke("mcp-servers:cancel-sign-in", name),
    signOut: (name) => ipcRenderer.invoke("mcp-servers:sign-out", name),
    remove: (name) => ipcRenderer.invoke("mcp-servers:remove", name),
  },
  /** Move this install's connected apps onto the FluxRouter account (the
   * consent button in Connected apps). Resolves the secret-free claim state. */
  claimLegacyComposio: () => ipcRenderer.invoke("composio:claim-legacy"),
  /** Reconnect connected apps on this computer after another one took over. */
  reconnectConnectedApps: () => ipcRenderer.invoke("composio:reconnect"),
  setCredential: (name, value) => ipcRenderer.invoke("credential:set", name, value),

  /** In-app auto-update. State object:
   *  { status: "idle"|"checking"|"available"|"downloading"|"downloaded"|"error",
   *    version?, percent?, message? }. onState fires immediately with the
   *    current state, then on every transition. Dormant in dev (no bridge). */
  updater: {
    reportNotice: (value) => ipcRenderer.invoke("update:notice-report", value),
    onNotice: (cb) => {
      const handler = (_event, version) => cb(version);
      ipcRenderer.on("update:notice", handler);
      return () => ipcRenderer.removeListener("update:notice", handler);
    },
    check: () => ipcRenderer.invoke("update:check"),
    download: () => ipcRenderer.invoke("update:download"),
    install: (proceed) => ipcRenderer.invoke("update:install", proceed === true),
    retry: () => ipcRenderer.invoke("update:retry"),
    getUpdatesEarly: () => ipcRenderer.invoke("update:get-early"),
    setUpdatesEarly: (early) => ipcRenderer.invoke("update:set-early", early === true),
    /** Step back to the previous version; takes nothing, the app asks before it quits. */
    preparePreviousVersion: () => ipcRenderer.invoke("update:prepare-previous-version"),
    onState: (cb) => {
      ipcRenderer
        .invoke("update:get-state")
        .then((s) => cb(s))
        .catch(() => {});
      const handler = (_event, s) => cb(s);
      ipcRenderer.on("update:state", handler);
      return () => ipcRenderer.removeListener("update:state", handler);
    },
  },
});
}
