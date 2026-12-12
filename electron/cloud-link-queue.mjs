// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cloud links (murage://open-cloud, murage://connect-cloud, murage://door): a list (door2s, DESIGN3 4.8) between the moment a link reaches main
// (open-url before or after ready, argv on a cold start, second-instance, the sealed handoff, the clipboard) and the moment
// main can act on it. Pure: no Electron. Nothing here logs on its own (handleCloudLink uses main's log, fixed reasons only); a door link carries a ticket.
//
// A link drains only when the app is ready, Cloud is live (the shared live gate, never a private switch) and the main window
// has loaded, so the Connect card it updates is on screen. Identical links are one entry; different links drain in arrival
// order, each after the one before it was handled. While Cloud is not live a link asks the gate for one bounded probe; an answered no drops the link and tells the person, no answer keeps it
// queued and says it is the connection (SE07).

import { parseDoorLink, parseOpenCloudLink } from "./cloud-door-link.mjs";
import { activateOrResume } from "./cloud-home-ipc.mjs";

/**
 * @param {object} deps
 * @param {() => boolean} deps.ready app.whenReady() has resolved
 * @param {() => boolean} deps.live the shared live gate (cloudHome.active())
 * @param {() => boolean} deps.windowLoaded the main window exists and its page has loaded
 * @param {(link: object) => (void | Promise<void>)} deps.handle acts on one link; never sees a link twice
 * @param {() => Promise<boolean | "unreachable">} deps.probe one bounded live probe (gate.probeForLink()); true when live, "unreachable" when
 *   Murage Cloud did not answer (offline, timeout, outage), false when it answered that Cloud is not open for this app
 * @param {(link: object) => void} deps.notLive the probe said no: tell the person once; the link is dropped
 * @param {(link: object) => void} deps.unreachable no answer (SE07): tell the person it is the connection; the link stays queued and drains on
 *   the live flip or the next drain (Try again)
 */
export function createCloudLinkQueue({ ready, live, windowLoaded, handle, probe = async () => false, notLive = () => {}, unreachable = () => {} }) {
  let pending = [];
  let probing = false, handling = false;
  // the person was told Cloud did not answer: later automatic drains wait for Try again, a new link or the live flip (no stacked dialogs)
  let toldUnreachable = false;

  function drain() {
    if (pending.length === 0 || handling || !ready()) return false;
    if (!live()) {
      if (probing || toldUnreachable) return false;
      probing = true;
      void Promise.resolve().then(probe).catch(() => false).then((answer) => {
        probing = false;
        if (pending.length === 0) return;
        if (answer === true || live()) { drain(); return; }
        if (answer === "unreachable") { toldUnreachable = true; unreachable(pending.at(-1)); return; }
        const dropped = pending.at(-1); pending = [];
        notLive(dropped);
      });
      return false;
    }
    if (!windowLoaded()) return false;
    const link = pending.shift();
    handling = true;
    void Promise.resolve().then(() => handle(link)).catch(() => {}).finally(() => { handling = false; drain(); });
    return true;
  }

  return {
    /** Waits in arrival order; a link identical to one already waiting is not added twice. */
    enqueue(link) {
      if (!link || typeof link.kind !== "string") return false;
      if (!pending.some((waiting) => waiting.kind === link.kind && waiting.url === link.url)) pending.push(link);
      toldUnreachable = false;
      drain(); return true;
    },
    drain,
    /** Try again on the "couldn't reach Murage Cloud" dialog: one more probe for the kept link. */
    retry() { toldUnreachable = false; return drain(); },
    /** The kind waiting, for the window to show (never the link itself). */
    pendingKind: () => pending.at(-1)?.kind ?? null,
  };
}

/**
 * Acts on one drained Cloud link (moved unchanged from main.mjs, which passes its deps). Its only log line is main's `log`
 * with a fixed reason or an error code, never the link: a door link carries a ticket.
 * @param {{ kind: string, url?: string }} link
 * @param {object} deps
 * @param {() => any} deps.getCloudHome main's Cloud home controller (client, open), or null while Cloud is off
 * @param {(event: { kind: string, homeId?: string }) => void} deps.tellCloudLinkWindow the main window hears the kind, never the link
 * @param {(kind: string) => void} deps.focusConnectCard raises the main window on its Connect card
 * @param {() => void} deps.raiseWindow raises the main window only (a silent home: the strip there opens it with its grace)
 * @param {(homeId: string) => void} [deps.showConnect] an idle home's resume disconnected it: show the Connect panel (activateOrResume)
 * @param {(line: string) => void} deps.log
 */
export async function handleCloudLink(link, { getCloudHome, tellCloudLinkWindow, focusConnectCard, raiseWindow, showConnect, log }) {
  // The paired home a link tried to open: when it does not answer, the strip opens it with its own grace (clouddiskdesk P6).
  let tried = null;
  try {
    const cloudHome = getCloudHome();
    const client = cloudHome?.client;
    if (!client) { log("[cloud] door: cloud-off"); return; }
    const paired = async (homeId) => Boolean(homeId) && (await client.pairedHomes()).some((home) => home.homeId === homeId);
    if (link.kind === "open-cloud") {
      const { homeId } = parseOpenCloudLink(link.url) ?? { homeId: null };
      if (await paired(homeId)) {
        tried = homeId;
        await activateOrResume(client, homeId, { backToConnect: showConnect }); // idle 30 days: "Press Open to get a code", no page (D1)
        cloudHome.open(homeId);
        tellCloudLinkWindow({ kind: "open-cloud", homeId });
        log("[cloud] door: open-cloud");
        return;
      }
      // Not connected to that home (or no home named): the Connect card comes forward. No page opens from a link (D1).
    }
    if (link.kind === "open-cloud" || link.kind === "connect-cloud") {
      if ((await client.pairedHomes()).length > 0) { focusConnectCard("connect-cloud"); log("[cloud] door: already-connected"); return; }
      // D1 (MC63): the card says "Press Connect to connect this computer to your Cloud." and the press opens the page.
      focusConnectCard("connect-cloud");
      tellCloudLinkWindow({ kind: "connect-cloud" });
      log("[cloud] door: connect-card");
      return;
    }
    const result = await client.acceptDoorLink(link.url);
    if (result.ignored) {
      // A repeat after success brings that home's Cloud window forward; a cancelled or expired Connect just shows the card.
      const homeId = parseDoorLink(link.url)?.homeId;
      if (await paired(homeId)) { await activateOrResume(client, homeId, { backToConnect: showConnect }); cloudHome.open(homeId); log("[cloud] door: already-connected"); return; }
      focusConnectCard("door");
      log("[cloud] door: no-pending-connect");
      return;
    }
    log("[cloud] door: connected");
    await client.activate(result.homeId);
    cloudHome.open(result.homeId);
    tellCloudLinkWindow({ kind: "door" });
  } catch (error) {
    log(`[cloud] door: ${typeof error?.code === "string" ? error.code : "failed"}`);
    // A door link that enrolled this computer and then got no health answer (at enrolment or when activated): the home is paired
    // now, so it is the same silent home.
    if (error?.code === "unreachable" && link.kind === "door") {
      const homeId = parseDoorLink(link.url)?.homeId;
      if (homeId && (await getCloudHome()?.client?.pairedHomes().catch(() => []))?.some((home) => home.homeId === homeId)) tried = homeId;
    }
    if (tried && error?.code === "unreachable") { raiseWindow(); tellCloudLinkWindow({ kind: "unreachable", homeId: tried }); return; }
    focusConnectCard(link.kind); // the card shows what happened (connectStatus().lastResult); never a dialog from a link
  }
}
