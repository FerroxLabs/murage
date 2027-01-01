// Murage Cloud B3 WP3: which desktop IPC channels the Cloud-home window may reach.
//
// Every channel the preload can call (and every channel main registers) belongs to exactly one class:
//
//   local-only  (the default)  The local computer: files, secrets, terminals, credentials, companion, backups,
//                              the browser/computer-use surfaces. Only the main Murage window may call it.
//   cloud-safe                 Harmless to a page that does not run on this computer. The main window AND the
//                              Cloud-home window may call it.
//   cloud-only                 Exists for the Cloud-home window (cloud-home:*). Only that window may call it.
//
// Enforcement is in main, in createOwnedMainIpc (main-ipc-trust.mjs), BEFORE the listener runs, from the sender's
// window kind (isOwnedMainSender -> main, isCloudHomeSender -> cloud). Nothing here trusts the renderer, and a
// channel with no entry is local-only, so forgetting one fails closed. ipc-channel-classes.node-test.mjs fails on
// any registered or preload channel that has no explicit entry below (like server/route-policy.test.ts).
//
// Pure module: no Electron import.

export const CLASS_LOCAL_ONLY = "local-only";
export const CLASS_CLOUD_SAFE = "cloud-safe";
export const CLASS_CLOUD_ONLY = "cloud-only";

/**
 * Channels (exact names or `prefix*`) that can NEVER be reached from the Cloud-home window, whatever the tables
 * below say. A belt over the braces: channelClass checks this first, so promoting one of these by mistake is inert.
 */
export const CLOUD_REFUSED_PATTERNS = Object.freeze([
  "cua:*",
  "engine:open-terminal",
  "engine:open-setup-terminal",
  "local-engine-login:*",
  "desktop:pick-folder",
  "desktop:open-server-log", // SE04: opens a file on THIS computer
  "desktop:surface-secret", // sync: the refused sender gets ""
  "credential:set",
  "model-signin:*",
  "backup-*",
  "companion:*",
  "companion-account:*",
  "mcp-servers:*",
]);

/** Cloud-safe channels. Keep this list short; promote a channel only with a reason. */
export const CLOUD_SAFE_CHANNELS = Object.freeze([
  "desktop:open-external", // main re-validates: a credential-free web URL (https only from a Cloud-home window), opened in the default browser
  "desktop:unread-count", // a number; main applies it to the main window only
  "approval-notification:show", // an OS notification; main validates the payload
  "cloud-attention:hello", // {session}: binds the window's delivery session; main derives the HOME from the Cloud window and accepts only the top frame on its origin
  "cloud-attention:offer", // routing ids only (kind, thread, request, delivery, an opaque ref) + the session; main derives the HOME from the Cloud window itself
  "cloud-attention:visible", // {threadId|null, focused}; the home is derived by main
  "cloud-attention:present", // the already server-filtered words for one ref main asked for (bounded: title 256, body 1024, icon 64 KB); main checks session and gen
  "cloud-attention:gone", // {session, ref, gen}: the window holds no payload for that ref
  "cloud-attention:freed", // one-way ack {session, refs}: payloads the window dropped (unknown refs ignored)
]);

/**
 * Cloud-only channels registered today (WP4). A cloud-home:* name that is NOT listed here or in LOCAL_ONLY_CHANNELS still
 * falls under the prefix below (cloud-only) so WP5's cloud-home:engine-login:* works, but ipc-channel-classes.node-test.mjs
 * fails on any REGISTERED cloud-home:* channel that is not listed explicitly in one of the two tables.
 */
export const CLOUD_ONLY_CHANNELS = Object.freeze([
  "cloud-home:browser-popout:open", // open a view for a bot in the sender's home only
  "cloud-home:browser-popout:close", // close a home view, or the pop-out sender's own view
  "cloud-home:browser-popout:state-now", // list only the sender's home or own pop-out
  "cloud-home:browser-popout:state", // main pushes a view's state to its owning Cloud window
  "cloud-home:request-sign-in", // sender-home bot and engine only; opens the existing local Connect sign-in
  "cloud-home:open-engine-sign-in", // S2: an engine name only; the sender's home's sign-in row in the local Connect panel
  "cloud-home:reachable", // is the home this window belongs to answering (main reads the sender's home; the window passes nothing)
  "cloud-home:disconnect-this", // Settings: disconnect this computer from the window's own home (sender's home only; no arguments)
]);

/** Cloud-only prefixes (WP5 registers cloud-home:engine-login:*). An exact entry in the tables wins over a prefix. */
export const CLOUD_ONLY_PREFIXES = Object.freeze(["cloud-home:"]);

/**
 * cloud-home:* channels that are NOT cloud-only: they serve the MAIN local window (B3 WP5, the engine sign-in
 * terminal, which is started from the desktop) and must be unreachable from the Cloud-home window, whose page is
 * served by a home. They carry the local-only class, so the gate refuses the Cloud-home window by name before any
 * listener runs, and they are exempted from the cloud-home: prefix below. main.mjs registers them only with the Cloud
 * flag on (registerEngineLoginIpc); a flag-off desktop registers none, so the flag-off snapshot is unchanged.
 * `cloud-home:engine-login:data` and `:closed` are main -> renderer sends, listed so the whole family is classified.
 */
export const MAIN_ONLY_CLOUD_CHANNELS = Object.freeze([
  "cloud-home:engine-login:start",
  "cloud-home:engine-login:input",
  "cloud-home:engine-login:stop",
  "cloud-home:engine-login:open-link",
  "cloud-home:engine-login:data",
  "cloud-home:engine-login:closed",
  // main -> local window: show the Connect panel (this computer was disconnected, from Settings or from My Cloud).
  "cloud-home:show-connect",
  "cloud-home:sign-in-requested", // main -> local window: the validated home, bot and engine to open in Connect
  // main -> local window: main handled a Cloud link; its kind (and an open-cloud home id) only, never the link.
  "cloud-home:link-event",
]);

/** Every other registered channel, listed explicitly (the test requires it) as local-only. */
export const LOCAL_ONLY_CHANNELS = Object.freeze([
  // android-device
  "android-device:frame",
  "android-device:input",
  "android-device:status",
  // app-readiness (main probes the main window; the ack comes back from its top frame only)
  "app-readiness:alive",
  // assemblyai
  "assemblyai:set-key",
  "assemblyai:status",
  "assemblyai:streaming-token",
  // backup-mode
  "backup-mode:create-recovery-key",
  "backup-mode:keep-recovery-key",
  "backup-mode:move-recovery-key",
  "backup-mode:recovery-key-cloud-notice",
  "backup-mode:restart",
  "backup-mode:save-recovery-key-copy",
  "backup-mode:status",
  // backup-schedule
  "backup-schedule:changes",
  "backup-schedule:clear-review",
  "backup-schedule:configure",
  "backup-schedule:defer-first",
  "backup-schedule:finish-first-run",
  "backup-schedule:run-now",
  "backup-schedule:select",
  "backup-schedule:set-up",
  "backup-schedule:status",
  // browser
  "browser:available",
  "browser:back",
  "browser:close",
  "browser:forget-profile",
  "browser:forward",
  "browser:layout",
  "browser:navigate",
  "browser:reload",
  "browser:set-human-control",
  "browser:state",
  // clipboard
  "clipboard:write",
  // companion-account
  "companion-account:computers",
  "companion-account:remove-computer",
  "companion-account:request-code",
  "companion-account:retry",
  "companion-account:sign-out",
  "companion-account:state",
  "companion-account:verify-code",
  // companion
  "companion:cloud-desktop",
  "companion:keep-awake",
  "companion:lan-pairing",
  "companion:pairing",
  "companion:refresh-tailscale",
  "companion:removal-status",
  "companion:remote-access",
  "companion:revoke",
  "companion:share-ask",
  "companion:start",
  "companion:state",
  "companion:stop",
  // cloud-home (the MAIN window's pairing UI: the Cloud window must never pair, unpair or open another home)
  "cloud-home:connect-cancel",
  "cloud-home:connect-paste",
  "cloud-home:connect-start",
  "cloud-home:connect-status",
  "cloud-home:disconnect",
  "cloud-home:join-waitlist",
  "cloud-home:list-bots",
  "cloud-home:list-engines",
  "cloud-home:list-homes",
  "cloud-home:owned-spend",
  "cloud-home:open",
  "cloud-home:state",
  // composio
  "composio:claim-legacy",
  "composio:reconnect",
  // credential
  "credential:set",
  // cua
  "cua:connection",
  "cua:linux-disable",
  "cua:linux-enable",
  "cua:linux-retry",
  "cua:linux-status",
  "cua:permissions",
  // browser-popout (the owned pop-out exception is separately channel-limited)
  "browser-popout:open",
  "browser-popout:close",
  "browser-popout:state-now",
  // desktop-viewer
  "desktop-viewer:close",
  "desktop-viewer:open",
  "desktop-viewer:state-now",
  // desktop-workspace
  "desktop-workspace:close",
  "desktop-workspace:layout",
  "desktop-workspace:open",
  "desktop-workspace:set-interactive",
  // desktop
  "desktop:artifact-action",
  "desktop:call-active",
  "desktop:capabilities",
  "desktop:export-diagnostics",
  "desktop:open-chat",
  "desktop:open-server-log",
  "desktop:pick-folder",
  "desktop:post-question",
  "desktop:quit",
  "desktop:reveal-workspace",
  "desktop:save-file",
  "desktop:server-launch",
  "desktop:skin",
  "desktop:surface-secret",
  "desktop:workspace-file-action",
  // dialog
  "dialog:confirm",
  // email-owner-signin (1.0.9 bot email): the owner act of turning email on; PKCE in main, owner-gated by modelSignInGate, token never reaches the renderer
  "email-owner-signin:cancel",
  "email-owner-signin:start",
  // engine
  "engine:open-setup-terminal",
  "engine:open-terminal",
  // Engine sign-in on this computer (1.0.14): main window only. :data and :closed are main -> renderer sends, classed by the prefix.
  "local-engine-login:open-terminal",
  "local-engine-login:preview",
  "local-engine-login:start",
  "local-engine-login:stop",
  // flux-connection, and the desktop Flux sign-in (opens the browser, saves the key in main)
  "flux-connection:mutate",
  "flux-connection:restart-app",
  "flux-signin:cancel",
  "flux-signin:start",
  // mcp-servers
  "mcp-servers:cancel-sign-in",
  "mcp-servers:mode",
  "mcp-servers:remove",
  "mcp-servers:save-secrets",
  "mcp-servers:sign-in",
  "mcp-servers:sign-out",
  "mcp-servers:use-own-app",
  // model-provider
  "model-provider:mutate",
  // model-signin
  "model-signin:cancel",
  "model-signin:sign-out",
  "model-signin:start",
  "model-signin:start-device",
  "model-signin:status",
  "model-signin:submit-code",
  // perm
  "perm:open-settings",
  "perm:request-mic",
  "perm:status",
  // phone-key (1.0.20 bot calls): the Settings key box hands the Vapi key to main once; main stores it encrypted, nothing reads it back
  "phone-key:remove",
  "phone-key:save",
  // screen
  "screen:frame",
  "screen:preview-intent",
  // skill-recorder
  "skill-recorder:permissions",
  "skill-recorder:save",
  "skill-recorder:start",
  "skill-recorder:stop",
  // speech
  "speech:finish",
  "speech:pcm",
  "speech:start",
  "speech:stop",
  // attention router (the local window only; a Cloud window uses the cloud-attention:* set above)
  "attention:hello",
  "attention:offer",
  "attention:visible",
  "attention:present",
  "attention:gone",
  "attention:freed",
  // notify-surfaces
  "notify-surfaces:capabilities",
  "notify-surfaces:ensure-permission",
  "notify-surfaces:get",
  "notify-surfaces:reset",
  "notify-surfaces:set",
  // startup-background
  "startup-background:status",
  "startup-background:update",
  // start-up screens: the cached picture, and the What's new request (startup:whats-new, main to renderer, is a send and needs no class)
  "startup-picture:save",
  "startup-picture:session-tip",
  "startup:ack-whats-new",
  "startup:pending-whats-new",
  // update
  "update:check",
  "update:get-early",
  "update:set-early",
  "update:download",
  "update:get-state",
  "update:notice-report",
  "update:install",
  "update:prepare-previous-version",
  "update:retry",
]);

/**
 * Channels main registers in a loop from a template string (backup-closed:${action}, backup-remote:${action}); the
 * preload calls them by their expanded names. All local-only.
 */
// attention-window:* is the attention windows' own gate (electron/attention-ipc.mjs), registered there and never from a Cloud window.
export const LOCAL_ONLY_PREFIXES = Object.freeze(["backup-closed:", "backup-remote:", "local-engine-login:", "attention-window:", "lent-computer:"]);

const mainOnlyCloud = new Set(MAIN_ONLY_CLOUD_CHANNELS);

const exact = new Map([
  ...LOCAL_ONLY_CHANNELS.map((channel) => [channel, CLASS_LOCAL_ONLY]),
  ...CLOUD_SAFE_CHANNELS.map((channel) => [channel, CLASS_CLOUD_SAFE]),
  ...CLOUD_ONLY_CHANNELS.map((channel) => [channel, CLASS_CLOUD_ONLY]),
]);

function matches(channel, pattern) {
  return pattern.endsWith("*") ? channel.startsWith(pattern.slice(0, -1)) : channel === pattern;
}

/** True when `channel` is covered by the never-from-the-cloud list. */
export function isCloudRefusedChannel(channel) {
  return typeof channel === "string" && CLOUD_REFUSED_PATTERNS.some((pattern) => matches(channel, pattern));
}

/** True when the channel has an explicit entry (exact or declared prefix), not just the fail-closed default. */
export function isClassified(channel) {
  if (typeof channel !== "string" || !channel) return false;
  return exact.has(channel) || mainOnlyCloud.has(channel) || CLOUD_ONLY_PREFIXES.some((p) => channel.startsWith(p)) || LOCAL_ONLY_PREFIXES.some((p) => channel.startsWith(p));
}

/**
 * The class of a channel. Unknown channels are local-only; the refused list wins over every table.
 * @param {unknown} channel
 * @returns {"local-only" | "cloud-safe" | "cloud-only"}
 */
export function channelClass(channel) {
  if (typeof channel !== "string" || !channel || isCloudRefusedChannel(channel)) return CLASS_LOCAL_ONLY;
  if (mainOnlyCloud.has(channel)) return CLASS_LOCAL_ONLY;
  const listed = exact.get(channel); // exact entries first: the pairing channels are cloud-home:* yet local-only
  if (listed) return listed;
  if (CLOUD_ONLY_PREFIXES.some((p) => channel.startsWith(p))) return CLASS_CLOUD_ONLY;
  return CLASS_LOCAL_ONLY;
}
