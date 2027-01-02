// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP4: the cloud-home:* IPC channels. Registered ONLY when the desktop Cloud flag is on (main.mjs calls
// registerCloudHomeIpc inside `if (cloudHome)`), through the owned-main gate, so the sender and the channel class are
// checked in main before any listener here runs.
//
//   cloud-home:state, :list-homes, :open, :connect-start, :connect-cancel, :connect-paste, :connect-status, :disconnect
//                                                                local-only   the MAIN (local) window's Connect UI.
//        (Door v2 is the one pairing path: there is no emailed-code channel; the add-another-computer mint has no channel.)
//        :connect-paste ("Use copied link") takes NO arguments: main reads the clipboard itself and answers the home id
//        only, so a door link or its ticket never crosses IPC in either direction.
//   cloud-home:list-bots                                         local-only   the bots of a paired home, id and name only:
//        a per-bot engine sign-in (CLOUD-ENGINES-DESIGN.md r8 R4) names the bot it is for.
//   cloud-home:list-engines                                      local-only   E1/S1 (PARITYFIX): which sign-in engines the
//        home has installed and signed in, from its /api/instances `cloud` field. Engine names and two booleans only;
//        null when the home does not say (an older home), and the Connect panel then offers every sign-in as before.
//        Pairing runs in the local window on purpose: the Cloud window is served by the home's partition and must never
//        be able to pair, unpair or open another home.
//   cloud-home:reachable                                         cloud-only    the Cloud window's "is my home answering".
//   cloud-home:disconnect-this                                   cloud-only    the Cloud window's Settings: disconnect THIS
//        computer from the home the window belongs to (main reads the sender's home; the window passes nothing), then
//        close the Cloud window and show the Connect panel in the local window.
//
// Nothing here returns a token, a key, a code or a signature. The control-plane account token is read in main and
// stays in main.
import { joinCloudWaitlist } from "./cloud-waitlist.mjs";
import { COPY as CLIENT_COPY, CloudHomeError } from "./cloud-home-client.mjs";
import { CloudHomeStoreError, HOME_ID } from "./cloud-home-store.mjs";

const GENERIC = "Something went wrong. Try again.";
export const KEYRING_NEEDED = "Murage needs your system keyring to connect. Set one up and try again.";
export const NOT_LIVE = "Cloud isn't available yet.";
/** The bot id shape the home's launcher accepts (server/cloud-home/engine-login.ts). */
const BOT_ID = /^[\w-]{1,64}$/;
/** The engines the Connect panel can sign in on a home (EngineLoginEngine). */
const CONNECT_ENGINES = Object.freeze(["claudeAgent", "codex", "grokAgent", "kimiAgent", "antigravityAgent", "opencodeGo"]);

/**
 * S1 consumer (contract owner of the field: L2, server/index.ts GET /api/instances on a home). Each instance keeps its
 * `driverKind` and carries `cloud: { installed: boolean, signedIn: boolean }`. An engine is installed when any of its
 * instances says so, and signed in when any installed one is. No instance with a `cloud` object: null (the home cannot say).
 */
export function cloudEngineInventory(body) {
  const instances = Array.isArray(body?.instances) ? body.instances : [];
  const reported = instances.filter((item) => item && typeof item === "object" && item.cloud && typeof item.cloud === "object"
    && typeof item.cloud.installed === "boolean" && typeof item.cloud.signedIn === "boolean");
  if (reported.length === 0) return null;
  return CONNECT_ENGINES.map((engine) => {
    const mine = reported.filter((item) => item.driverKind === engine);
    const installed = mine.some((item) => item.cloud.installed === true);
    return { engine, installed, signedIn: installed && mine.some((item) => item.cloud.installed === true && item.cloud.signedIn === true) };
  });
}

/** The engines a Cloud window may ask this computer to sign in (the local Connect panel offers each). */
const SIGN_IN_ENGINES = Object.freeze(["claudeAgent", "codex", "grokAgent", "kimiAgent", "opencodeGo"]);
const SIGN_IN = "Sign in to your Murage account first, then try again.";

/** What a person may read. CloudHomeError carries plain copy already; anything else is hidden behind a generic line. */
export function friendlyCloudHomeError(error) {
  // store-refused: no usable system keyring (Linux without gnome-keyring/KWallet, or safeStorage unavailable). Fixed copy only: the
  // store's own reason text is never passed on, and nothing about keys is read from the error.
  if (error instanceof CloudHomeStoreError && error.code === "store-refused") return KEYRING_NEEDED;
  // A home that does not answer: the pointer to My Cloud. A home that answered keeps its own words.
  if (error instanceof CloudHomeError && error.code === "unreachable") return CLIENT_COPY.unreachableAsk;
  return error instanceof CloudHomeError && error.message ? error.message : GENERIC;
}

/**
 * Every Open of a paired home (the Cloud panel's Open, an open-cloud link, a repeated door link in main.mjs): activate it. On
 * idle (30 days unused, a cold start too) resume() keeps the record; only the Open button (openPage) opens the emailed-code
 * step for this same key (D1: no page from a link), then it activates again. A resume that finds this computer removed goes back to Connect. Any other refusal is thrown as it came:
 * no friction on a routine open.
 */
export async function activateOrResume(client, homeId, { backToConnect, openPage = false } = {}) {
  try { await client.activate(homeId); }
  catch (error) {
    if (!(error instanceof CloudHomeError && error.code === "needs-repair" && error.reason === "idle" && typeof client.resume === "function")) throw error;
    const resumed = await client.resume(homeId, { openPage });
    if (resumed.disconnected) backToConnect?.(homeId);
    if (!resumed.ok) throw plain(String(resumed.message));
    await client.activate(homeId);
  }
}

/** An error whose message is already plain copy for a person. */
const plain = (message) => Object.assign(new Error(message), { plain: true });
const noArgs = (args) => { if (args.length) throw plain("Invalid request."); };
const homeIdArg = (args) => {
  if (args.length !== 1 || typeof args[0] !== "string" || !HOME_ID.test(args[0])) throw plain("Invalid request.");
  return args[0];
};

/**
 * @param {{ handle: Function }} gate createOwnedMainIpc result
 * @param {object} deps
 * @param {{ client: any, open: (homeId: string) => unknown, senderHomeId: (event: any) => string | null }} deps.cloudHome installCloudHome's controller
 * @param {() => (string | undefined | null)} deps.getCpToken the signed-in Murage account's bearer, read in main
 * @param {(homeId: string) => void} [deps.showConnect] close the Cloud window and show the Connect panel in the local window
 * @param {(request: {homeId: string, bot: string, engine: string}) => boolean | Promise<boolean>} [deps.showSignIn] open the existing Connect engine sign-in in the local window
 * @param {"staging" | "prod"} [deps.cpEnvironment] main passes the shared resolver's environment; "prod" when absent
 * @param {{ readText: () => Promise<string> | string }} [deps.clipboard] Electron's clipboard, read in main for "Use copied link"
 */
export function registerCloudHomeIpc(rawGate, { cloudHome, getCpToken, cpEnvironment = "prod", showConnect, showSignIn, clipboard, active = () => cloudHome.active?.() !== false }) {
  const { client } = cloudHome;
  // Registered at every start as refusing stubs: while Cloud is not live every call that would start new work is refused
  // before any work runs. The one exception is `continuing`: a channel an ALREADY-OPEN Cloud window uses for the task it is
  // in the middle of (going not-live never closes that window, so it must keep working until the person closes it).
  const fromOpenCloudWindow = (event) => { try { return typeof cloudHome.senderHomeId === "function" && cloudHome.senderHomeId(event) !== null; } catch { return false; } };
  // `notLive` answers a read-only channel quietly while Cloud is not live (cloud-home:state is polled on every Home render;
  // throwing there filled the log with "Error occurred in handler" and told the person nothing).
  const gate = { handle: (channel, fn, { continuing = false, notLive } = {}) => rawGate.handle(channel, (event, ...args) => {
    if (!active() && !(continuing && fromOpenCloudWindow(event))) {
      if (notLive) return (async () => notLive(args))();
      throw new Error(NOT_LIVE);
    }
    return fn(event, ...args);
  }) };
  /** Back to the Connect panel: the Cloud window closes, the local window shows Connect. */
  const backToConnect = (homeId) => { if (typeof showConnect === "function") showConnect(homeId); else cloudHome.close?.(homeId); };
  const cpToken = () => {
    const token = getCpToken();
    if (typeof token !== "string" || !token) throw plain(SIGN_IN);
    return token;
  };
  const guard = async (work) => { try { return await work(); } catch (error) { throw new Error(error?.plain ? error.message : friendlyCloudHomeError(error)); } };

  gate.handle("cloud-home:state", (_event, ...args) => guard(async () => {
    noArgs(args);
    return { enabled: true, cpSignedIn: Boolean(getCpToken()), paired: await client.pairedHomes() };
  }), { notLive: (args) => { noArgs(args); return { enabled: false }; } });

  gate.handle("cloud-home:list-homes", (_event, ...args) => guard(async () => {
    noArgs(args);
    if (client.desktopGrantsEnabled) return client.listHomes();
    const [homes, paired] = await Promise.all([client.listHomes({ cpToken: cpToken(), cpEnvironment }), client.pairedHomes()]);
    const pairedIds = new Set(paired.map((home) => home.homeId));
    return homes.filter((home) => HOME_ID.test(String(home?.id))).map((home) => ({
      id: home.id, name: typeof home.name === "string" ? home.name : "Cloud home", status: String(home.status ?? ""),
      reachable: typeof home.publicOrigin === "string", paired: pairedIds.has(home.id),
    }));
  }));

  if (client.desktopGrantsEnabled) {
    gate.handle("cloud-home:owned-spend", (_event, ...args) => guard(() => client.desktopSpend(homeIdArg(args))));
  }

  gate.handle("cloud-home:join-waitlist", (_event, ...args) => joinCloudWaitlist(...args));

  // BUYCONNECT step 1: no argument is the plain Connect; "buy" (Get Murage Cloud) or "cloud" (Connect my Cloud) starts the
  // Connect that waits for the purchase. Nothing else is accepted.
  gate.handle("cloud-home:connect-start", (_event, ...args) => guard(async () => {
    if (args.length > 1 || (args.length === 1 && args[0] !== "buy" && args[0] !== "cloud")) throw plain("Invalid request.");
    return client.startConnect({ cpEnvironment, ...(args.length === 1 ? { via: args[0] } : {}) });
  }));

  // door2s I9: exactly one argument, the attempt the card was showing (64 hex, its key's hash).
  gate.handle("cloud-home:connect-cancel", (_event, ...args) => guard(async () => {
    if (args.length !== 1 || typeof args[0] !== "string" || !/^[0-9a-f]{64}$/.test(args[0])) throw plain("Invalid request.");
    return client.cancelConnect(args[0]);
  }));

  gate.handle("cloud-home:connect-paste", (_event, ...args) => guard(async () => {
    noArgs(args); // the window never hands main a link: main reads the clipboard itself
    let text = "";
    // Electron 45: readText resolves to the text; String() of the Promise would be "[object Promise]".
    try { text = typeof clipboard?.readText === "function" ? String((await clipboard.readText()) ?? "") : ""; } catch { text = ""; }
    const result = await client.pasteDoorLink(text);
    text = "";
    if (result?.ignored) throw plain("Press Connect first, then use the copied link.");
    return { homeId: result.homeId };
  }));

  gate.handle("cloud-home:connect-status", (_event, ...args) => guard(async () => {
    noArgs(args);
    return client.connectStatus({ cpEnvironment });
  }));

  // door2s I9: the card sends the home and the device it showed.
  gate.handle("cloud-home:disconnect", (_event, ...args) => guard(async () => {
    if (args.length !== 2 || typeof args[1] !== "string" || !/^[\w-]{1,128}$/.test(args[1])) throw plain("Invalid request.");
    const homeId = homeIdArg(args.slice(0, 1));
    await client.disconnect(homeId, args[1]);
    client.deactivate?.(homeId);
    cloudHome.close?.(homeId);
    return { disconnected: true };
  }));

  gate.handle("cloud-home:open", (_event, ...args) => guard(async () => {
    const reconnecting = args.length === 2 && args[1] === true;
    const homeId = homeIdArg(reconnecting ? args.slice(0, 1) : args);
    try {
      // pin + version + token; refuses on a mismatch with plain copy. The Open button is the one place a day-31 page opens (D1).
      await activateOrResume(client, homeId, { backToConnect, openPage: true });
    } catch (error) {
      // The local window owns startup grace: the Cloud window cannot mount until activation succeeds.
      // Only this transport/startup error is retryable; hard refusals still go through the normal guard.
      if (reconnecting && error instanceof CloudHomeError && error.code === "unreachable") return { opened: false };
      throw error;
    }
    cloudHome.open(homeId);
    return { opened: true };
  }));

  gate.handle("cloud-home:list-bots", (_event, ...args) => guard(async () => {
    const homeId = homeIdArg(args);
    // No transcript: `messages=0` pages nothing in, and only each bot's id and name leave main.
    const response = await client.fetch(homeId, "/api/bots?messages=0");
    if (response.status !== 200) throw plain(GENERIC);
    let body;
    try { body = await response.json(); } catch { throw plain(GENERIC); }
    const bots = Array.isArray(body?.bots) ? body.bots : [];
    return bots.filter((bot) => typeof bot?.id === "string" && BOT_ID.test(bot.id))
      .map((bot) => ({ id: bot.id, name: typeof bot.name === "string" && bot.name.trim() ? bot.name.slice(0, 120) : bot.id }));
  }));

  gate.handle("cloud-home:list-engines", (_event, ...args) => guard(async () => {
    const homeId = homeIdArg(args);
    const response = await client.fetch(homeId, "/api/instances");
    if (response.status !== 200) throw plain(GENERIC);
    let body;
    try { body = await response.json(); } catch { throw plain(GENERIC); }
    return cloudEngineInventory(body);
  }));

  gate.handle("cloud-home:request-sign-in", (event, ...args) => guard(async () => {
    const request = args[0];
    if (args.length !== 1 || !request || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).some(key => key !== "bot" && key !== "engine")
      || typeof request.bot !== "string" || !BOT_ID.test(request.bot) || !SIGN_IN_ENGINES.includes(request.engine)) throw plain("Invalid request.");
    const homeId = cloudHome.senderHomeId(event);
    if (typeof homeId !== "string" || !HOME_ID.test(homeId)) throw plain("Invalid request.");
    if (typeof showSignIn !== "function" || !await showSignIn({ homeId, bot: request.bot, engine: request.engine })) {
      throw plain("Open Murage on this computer, then try signing in again.");
    }
    return { requested: true };
  }));

  // S2 (PARITYFIX): the Cloud window's setup card asks for an engine's sign-in. One engine name; the home is the sender's.
  gate.handle("cloud-home:open-engine-sign-in", (event, ...args) => guard(async () => {
    const engine = args[0];
    if (args.length !== 1 || typeof engine !== "string" || !SIGN_IN_ENGINES.includes(engine)) throw plain("Invalid request.");
    const homeId = cloudHome.senderHomeId(event);
    if (typeof homeId !== "string" || !HOME_ID.test(homeId)) throw plain("Invalid request.");
    if (typeof showSignIn !== "function" || !await showSignIn({ homeId, engine })) {
      throw plain("Open Murage on this computer, then try signing in again.");
    }
    return { requested: true };
  }));

  gate.handle("cloud-home:reachable", (event, ...args) => guard(async () => {
    noArgs(args);
    const homeId = cloudHome.senderHomeId(event);
    if (!homeId) throw plain(GENERIC);
    let result = await client.status(homeId);
    if (!result.ok && result.code === "needs-repair" && typeof client.resume === "function") {
      // The home no longer knows this computer: resume() tells a revoked computer (403: forgotten) from a passing failure.
      const resumed = await client.resume(homeId);
      if (resumed.disconnected) { backToConnect(homeId); result = { ok: false, code: "disconnected", message: resumed.message }; }
      // Not removed: a paused account or a passing refusal. The record stays; say what is happening instead of "pair it again".
      else if (resumed.ok) result = { ok: true };
      else result = { ok: false, code: resumed.code, message: resumed.message };
    }
    return result.ok ? { ok: true } : { ok: false, code: String(result.code), message: String(result.message) };
  }), { continuing: true });

  gate.handle("cloud-home:disconnect-this", (event, ...args) => guard(async () => {
    noArgs(args);
    const homeId = cloudHome.senderHomeId(event);
    if (!homeId) throw plain(GENERIC);
    await client.disconnect(homeId); // revokes this device at the home (native confirm), then forgets the record
    client.deactivate?.(homeId);
    // The answer goes back to the window first; then it closes and the local window shows the Connect panel.
    setTimeout(() => backToConnect(homeId), 0);
    return { disconnected: true };
  }));
}
