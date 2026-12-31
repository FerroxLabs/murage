// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { connectionStatusFailureSentence } from "../../shared/connected-app-errors";
import type { ConnectorPanelFields } from "@/components/PluginsPanel";
import { api } from "@/state/store";
import { forgetCachedInventory, readCachedInventory, writeCachedInventory } from "./connected-apps-cache";
import type { AppCard as ToolkitCard } from "./app-catalog";

export interface ConnectedAppsAdmission {
  outcome: "held" | "completed" | "deferred" | "failed";
  reason: string;
  retryAt?: number;
  status?: number;
  attempted?: boolean;
}
export let cachedConnectedAppsAdmission: ConnectedAppsAdmission | undefined;
const admissionListeners = new Set<(status: ConnectedAppsAdmission | undefined) => void>();
export function rememberConnectedAppsAdmission(value: ConnectedAppsAdmission | undefined) {
  if (!value) return;
  // A late unrelated success cannot erase a still-active refusal.
  const terminalRecovery = value.outcome === "failed" && value.reason === "credential_recovery_failed";
  if (!terminalRecovery && (cachedConnectedAppsAdmission?.retryAt ?? 0) > Date.now()
    && (value.retryAt ?? 0) < (cachedConnectedAppsAdmission?.retryAt ?? 0)) return;
  cachedConnectedAppsAdmission = value;
  for (const listener of admissionListeners) listener(value);
}
export function subscribeConnectedAppsAdmission(listener: (status: ConnectedAppsAdmission | undefined) => void) {
  admissionListeners.add(listener); listener(cachedConnectedAppsAdmission);
  return () => { admissionListeners.delete(listener); };
}

export interface ConnectorStatus {
  connected: boolean;
  pending?: boolean;
  status?: string;
  statusReason?: string;
  /** A call to this app was refused: the sign-in needs doing again. */
  needsReconnect?: boolean;
  accounts?: Array<{
    id: string;
    alias?: string;
    status: string;
    statusReason?: string;
    needsReconnect?: boolean;
  }>;
}

// The panel is a modal and unmounts whenever it closes. Keep the last known
// account inventory at module scope so reopening never flashes every service
// as disconnected while a fresh secure status check runs in the background.
export let cachedConnectorStatus: Record<string, ConnectorStatus> | null = null;
export let cachedConnectorStatusAt = 0;
export let cachedConnectorStatusAuthoritative = true;
let connectorStatusRequest: Promise<ConnectorInventory> | null = null;
/** The scope of the owner incarnation the last confirmed answer came from; null until one answered with a scope. */
let knownInventoryScope: string | null = null;
/** The server's card for every connected slug (logo, name), kept with the
 * inventory so the Connected tab can show apps no loaded list carries. */
export let inventoryApps: Record<string, ToolkitCard> = {};

/** true after the last inventory answer said credentials.bin could not be
 * read this launch. Config then cannot vouch for which keys exist, so the
 * lock stands down and the panel shows what it remembers, as it always did. */
let credentialStoreUnreadable = false;
/** why, in the server's closed words (locked, denied, missing, timeout, corrupt, unknown); "" when unknown or readable */
let credentialStoreCauseWord = "";

/** One plain sentence saying what to do about each cause; empty for no cause. */
export function credentialStoreCauseAdvice(cause: string): string {
  switch (cause) {
    case "locked": return "Your system keychain is locked. Unlock it, then restart Murage (it reads saved keys at launch).";
    case "denied": return "The system denied Murage access to its saved keys. Allow access in your keychain or keyring settings, then restart Murage.";
    case "missing": return "No keychain or keyring service was found. Start or install one (on Linux, a Secret Service such as GNOME Keyring), then restart Murage.";
    case "timeout": return "The system keychain did not answer in time. Restart Murage in a moment (it reads saved keys at launch).";
    case "corrupt": return "The saved keys file could not be decoded.";
    default: return "";
  }
}

export function credentialStoreCause(): string {
  return credentialStoreCauseWord;
}

/** What a scope on an answer means for the remembered list. `equal`: confirmed. `replaced`: another owner incarnation, the
 * remembered list and its saved copy are dropped. `unknown`: the server could not say (null), nothing is confirmed and
 * nothing is dropped; the remembered list stays, marked stale. A saved entry with no scope (1.0.22) is never equal. */
export function noteInventoryScope(scope: unknown): "equal" | "replaced" | "unknown" {
  if (typeof scope !== "string" || scope === "") return "unknown";
  const disk = readCachedInventory();
  const remembered = knownInventoryScope ?? disk?.scope ?? null;
  knownInventoryScope = scope;
  if (remembered === scope) return "equal";
  if (cachedConnectorStatus !== null || disk !== null) {
    cachedConnectorStatus = null;
    cachedConnectorStatusAt = 0;
    forgetCachedInventory();
  }
  return "replaced";
}

/** The list a view falls back to when the server cannot answer: this window's, else the saved one. A saved list of another
 * owner incarnation is already gone: the answer that named the new scope removed it (noteInventoryScope). */
function rememberedServices(): Record<string, ConnectorStatus> {
  return cachedConnectorStatus ?? readCachedInventory()?.services ?? {};
}

/** Painted from the saved copy of an earlier launch, before any answer has confirmed it. */
export function isRememberedUnconfirmed(): boolean {
  return cachedConnectorStatus === null && readCachedInventory() !== null;
}
export interface ConnectorInventory {
  panel?: ConnectorPanelFields & { configured: boolean };
  failure?: { message: string; status: number };
  admission?: ConnectedAppsAdmission;
  services: Record<string, ConnectorStatus>;
  /** false when the server could not read the credential store: the list is
   * then "we do not know", and nothing may be cleared on the strength of it */
  authoritative: boolean;
  /** false when the server answered before its connection backend was
   * ready (the first moments after a launch or an update). Its empty list
   * means "not yet", never "nothing is connected". */
  backendReady?: boolean;
  /** a card for each connected slug, from the server's held catalog */
  apps?: Record<string, ToolkitCard>;
  /** the server answered from what it last knew and is refreshing it: usable
   * now, ask again shortly */
  revalidating?: boolean;
  /** true only when the server answered with the list itself; false for a remembered list the server could not confirm. */
  confirmed?: boolean;
}

/** Warm the account inventory once the app server is ready. Concurrent panel
 * opens share the same request, and recent data survives modal unmounts. */
/** `ownerClick`: the owner pressed Refresh or Retry (not an automatic reload): the server lets it past an upstream backoff, except a 429 or a Retry-After. */
export function preloadConnectedApps(force = false, serverForce = force, ownerClick = false): Promise<ConnectorInventory> {
  // No time-based skip: the renderer has no signal that the owner changed, so only the server's scope can say whether the
  // remembered list is still this owner's. Every ask goes out; the server answers from its held snapshot.
  if (connectorStatusRequest) {
    // An automatic read cannot carry the owner's request to bypass a transient hold.
    if (ownerClick) return connectorStatusRequest.then(() => preloadConnectedApps(true, true, true));
    return connectorStatusRequest;
  }
  connectorStatusRequest = api(serverForce ? `/api/connectors/connected?force=1${ownerClick ? "&click=1" : ""}` : "/api/connectors/connected")
    .then((response) => {
      rememberConnectedAppsAdmission(response.admission);
      noteInventoryScope(response.inventoryScope);
      const panel = response.migration ? response : undefined;
      const services: Record<string, ConnectorStatus> = response.services ?? {};
      // An unreadable credential store tells us nothing about what is
      // connected. Keep the last inventory we were sure about instead.
      if (response.credentialStore === "unavailable") {
        credentialStoreUnreadable = true;
        credentialStoreCauseWord = typeof response.credentialStoreCause === "string" ? response.credentialStoreCause : "";
        return { panel, admission: cachedConnectedAppsAdmission, services: rememberedServices(), authoritative: false, confirmed: false };
      }
      credentialStoreUnreadable = false;
      credentialStoreCauseWord = "";
      // Not ready yet: remembered accounts, if any, stand; nothing is cached
      // on the strength of an answer that does not know.
      if (response.configured === false) {
        return { panel, admission: cachedConnectedAppsAdmission, services: rememberedServices(), authoritative: false, backendReady: false, confirmed: false };
      }
      // The server has nothing remembered and its first answer has not come
      // back yet: an empty list here is "not yet", never "nothing connected".
      if (response.known === false) {
        return { panel, admission: cachedConnectedAppsAdmission, services: rememberedServices(), authoritative: false, revalidating: true, confirmed: false };
      }
      const revalidating = response.revalidating === true;
      cachedConnectorStatus = services;
      // A list still being refreshed is not held as fresh: the next ask goes out.
      cachedConnectorStatusAt = revalidating ? 0 : Date.now();
      cachedConnectorStatusAuthoritative = true;
      if (response.apps && typeof response.apps === "object") inventoryApps = { ...inventoryApps, ...response.apps };
      writeCachedInventory(services, Date.now(), undefined, typeof response.inventoryScope === "string" ? response.inventoryScope : null);
      return { panel, admission: cachedConnectedAppsAdmission, services, authoritative: true, confirmed: true, apps: inventoryApps, ...(revalidating ? { revalidating } : { revalidating: false }) };
    })
    .catch(error => ({ admission: cachedConnectedAppsAdmission, services: rememberedServices(), authoritative: false, confirmed: false, failure: { message: connectionStatusFailureSentence(error?.status), status: error?.status } }))
    .finally(() => {
      connectorStatusRequest = null;
    });
  return connectorStatusRequest;
}

/** The inventory request already in flight, if any — the app warms one on
 * connect. The locked panel awaits THIS rather than starting its own, so it
 * learns whether the credential store was readable without sending a single
 * connector request of its own. */
export function pendingConnectedApps(): Promise<ConnectorInventory> | null {
  return connectorStatusRequest;
}

export function isCredentialStoreUnreadable(): boolean {
  return credentialStoreUnreadable;
}

export function rememberConnectedApps(services: Record<string, ConnectorStatus>, authoritative: boolean) {
  // A list the server said it is still refreshing keeps its "not fresh" stamp:
  // re-stamping it would make a reopen skip the server for 30 seconds.
  const stillRefreshing = cachedConnectorStatus !== null && cachedConnectorStatusAt === 0;
  cachedConnectorStatus = services;
  if (!stillRefreshing) cachedConnectorStatusAt = Date.now();
  cachedConnectorStatusAuthoritative = authoritative;
}
