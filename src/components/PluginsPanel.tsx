import { disconnectFailureSentence } from "../../shared/connected-app-errors";
import { CONNECTOR_SAFE_READS } from "../../shared/connector-safe-reads";
import { cachedConnectedAppsAdmission, rememberConnectedAppsAdmission, subscribeConnectedAppsAdmission, type ConnectedAppsAdmission, cachedConnectorStatus, inventoryApps, preloadConnectedApps, pendingConnectedApps, isCredentialStoreUnreadable, credentialStoreCause, credentialStoreCauseAdvice, isRememberedUnconfirmed, rememberConnectedApps, type ConnectorStatus } from "@/lib/connected-apps-preload";
export { preloadConnectedApps, pendingConnectedApps, isCredentialStoreUnreadable, type ConnectorStatus, type ConnectorInventory } from "@/lib/connected-apps-preload";
// Connected apps marketplace, backed by Composio Sessions. The catalog is
// 2,000+ apps (server/app-catalog.ts): first paint is the featured apps
// from the copy on disk, typing searches the whole catalog, and "All apps"
// is a windowed, paged list. Icons resolve logo → favicon → monogram.
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Check, Loader2, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { api, useStore } from "@/state/store";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { openPurchasePage, opensPurchasePages } from "@/lib/native-shell";
import { readCachedInventory, writeCachedInventory } from "@/lib/connected-apps-cache";
// The MCP servers tab is desktop-only and heavy (the paste parser rides with it),
// so it loads when the tab is opened, not with the first paint.
const McpServersPanel = lazy(() => import("./McpServersPanel").then((module) => ({ default: module.McpServersPanel })));
import {
  APPS_CLAIM,
  ConnectedAppsLock,
  connectedAppsLockState,
  FLUX_KEY_FIELD_SELECTOR,
  focusSettingsField,
  OwnKeyRetiredLine,
  showOwnKeyRetiredLine,
} from "./ConnectedAppsLock";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { openExternalPage } from "@/lib/open-external";
import { FLUX_DASHBOARD_BILLING_PAGE } from "../../shared/flux-links";
import {
  appCountParts,
  appsClaimFor,
  catalogNotice,
  collapseDuplicateCards,
  connectedCards,
  isConnection,
  matchesSearch,
  NEEDS_OWN_SIGN_IN_SHORT,
  type AppCard,
  type CatalogFallbackReason,
} from "@/lib/app-catalog";
import { VirtualRows } from "./VirtualRows";
import { useLayerContainer } from "./LayerSlot";
import { LayerSurface } from "./LayerSurface";
import type { ConfirmedConnectLabel } from "@/lib/connect-app";
import { ConnectLabelForm } from "./ConnectLabelForm";
import { settingsTabKeys } from "./settings/pages/settings-tab-keys";
import { accountDisplayName, ConnectedAccountLine, ON_CARD } from "./ConnectedAppsSurfaces";

type ToolkitCard = AppCard;

/**
 * What the Connected tab's count says, and the line under it.
 *
 * It counted every status entry with an account in any state, including the
 * connection service's own plumbing that the list never shows, so the tab
 * said 12 while a bot, asked, listed the 11 apps it could use (0.1.60 Linux
 * customer pass). The count is now the apps a bot can use; an app whose only
 * account is expired, failed or half connected is told apart in words.
 *
 * It counts the inventory, never the loaded cards: in 0.1.60 an app missing
 * from the loaded list (six of the owner's thirteen, with the curated list
 * showing) was left out of both the count and the tab (0.1.61 L17 Part B).
 */
export function connectedTabSummary(
  status: Record<string, ConnectorStatus>,
): { ready: number; notReady: number; note: string } {
  let ready = 0;
  let notReady = 0;
  for (const [slug, service] of Object.entries(status)) {
    if (!isConnection(slug, service)) continue;
    if (service.connected) ready++;
    else notReady++;
  }
  const note = notReady === 0
    ? ""
    : notReady === 1
      ? "1 more app is not ready yet. Finish connecting it or reconnect it below."
      : `${notReady} more apps are not ready yet. Finish connecting them or reconnect them below.`;
  return { ready, notReady, note };
}

/** How often, and how many times, the panel asks again while the server
 * checks its copy of the catalog: 80 seconds, past the 45-second walk. */
export const CATALOG_POLL_MS = 4_000;
export const CATALOG_POLLS = 20;
/** How long the panel keeps asking while the connection backend comes up. */
const BACKEND_WAIT_MS = 1_500;
const BACKEND_WAIT_TRIES = 10;
/** Asking again for the checked list while the server refreshes behind a remembered one. */
/** How often connected apps that cannot be reached are asked again. */
const RECOVERY_POLL_MS = 20_000;
const REVALIDATE_POLLS = 8;
/** Five seconds a try for ten minutes: at least the sign-in link's whole life. */
const PANEL_SIGN_IN_POLLS = 120;
const REVALIDATE_POLL_MS = 2_500;

/** What GET /api/connectors/catalog answers about the catalog itself. */
export interface CatalogAnswer {
  source: "api" | "cache" | "curated";
  reason?: CatalogFallbackReason;
  detail?: { loaded: number; total: number | null };
  total: number | null;
  revalidating: boolean;
  allApps: boolean;
}

export function catalogAnswerFrom(response: Record<string, unknown> | null | undefined): CatalogAnswer {
  const source = response?.source === "api" || response?.source === "cache" ? response.source : "curated";
  const detail = response?.detail as CatalogAnswer["detail"] | undefined;
  return {
    source,
    ...(typeof response?.reason === "string" ? { reason: response.reason as CatalogFallbackReason } : {}),
    ...(detail && typeof detail.loaded === "number" ? { detail } : {}),
    total: typeof response?.total === "number" ? response.total : null,
    revalidating: response?.revalidating === true,
    // An older harness never sent it: All apps needs the new routes.
    allApps: response?.allApps === true,
  };
}

export function disconnectAccountConfirmation(
  service: string,
  account: { id: string; alias?: string },
  index = 0,
) {
  const identity = `“${accountDisplayName(account, service, index)}”`;
  return `Disconnect ${identity} from ${service}? Only this ${service} account will be revoked. Your other ${service} accounts will stay connected.`;
}

export function requiresAccountAlias(message: string) {
  return /account alias.*existing connection.*not replaced/i.test(message);
}

/** What the server says about which broker holds the user's connected apps
 * (see `connectorPanelFields` in server/composio.ts). Secret-free. */
export interface ConnectorPanelFields {
  admission?: ConnectedAppsAdmission;
  broker: "flux" | "legacy" | null;
  migration: {
    state: "none" | "legacy" | "offered" | "pending" | "claimed" | "claim-conflict" | "abandoned" | "moved-elsewhere" | "legacy-retired";
    legacyUntil: string | null;
    code?: string;
    accountKind?: "personal" | "shared";
    tokenError?: string;
    installationId?: string;
    at?: string;
  };
  fluxConfigured: boolean;
  fluxBrokerEnabled: boolean;
  freeRunsRemainingToday: number | null;
}

export const EMPTY_CONNECTOR_PANEL_FIELDS: ConnectorPanelFields = {
  broker: null,
  migration: { state: "none", legacyUntil: null },
  fluxConfigured: false,
  fluxBrokerEnabled: false,
  freeRunsRemainingToday: null,
};

export function connectorPanelFieldsFrom(response: Partial<ConnectorPanelFields> | null | undefined): ConnectorPanelFields {
  return {
    ...(response?.admission ? { admission: response.admission } : {}),
    broker: response?.broker === "flux" || response?.broker === "legacy" ? response.broker : null,
    migration: response?.migration && typeof response.migration.state === "string"
      ? response.migration
      : EMPTY_CONNECTOR_PANEL_FIELDS.migration,
    fluxConfigured: response?.fluxConfigured === true,
    fluxBrokerEnabled: response?.fluxBrokerEnabled === true,
    freeRunsRemainingToday: typeof response?.freeRunsRemainingToday === "number" ? response.freeRunsRemainingToday : null,
  };
}

export function connectedAppsRecoveryMessage(status: ConnectedAppsAdmission | undefined): string | null {
  return status?.outcome === "failed" && status.reason === "credential_recovery_failed"
    ? "Connected apps recovery could not finish. Try again." : null;
}

export function connectedAppsAdmissionTime(status: ConnectedAppsAdmission | undefined, now = Date.now()): string | null {
  if (!status?.retryAt || status.retryAt <= now) return null;
  const date = new Date(status.retryAt);
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString()} ${time}`;
}

const CLAIM_TO_MIGRATION_STATE = {
  none: "none", offered: "offered", pending: "pending", claimed: "claimed",
  conflict: "claim-conflict", abandoned: "abandoned",
} as const;

/** The claim state the main process just returned, in the shape the panel's
 * migration field already uses, so the button's result paints immediately
 * instead of waiting for the next connectors response. */
export function migrationFromClaim(
  claim: { state: keyof typeof CLAIM_TO_MIGRATION_STATE; code?: string; installationId?: string; at?: string } | null | undefined,
  legacyUntil: string | null,
): ConnectorPanelFields["migration"] {
  const state = claim && CLAIM_TO_MIGRATION_STATE[claim.state];
  if (!state) return { state: "none", legacyUntil };
  const migration: ConnectorPanelFields["migration"] = { state, legacyUntil };
  if (claim?.code) migration.code = claim.code;
  if (claim?.installationId) migration.installationId = claim.installationId;
  if (claim?.at) migration.at = claim.at;
  return migration;
}

export type ConnectedAppsNoticeAction = "enable-flux" | "open-settings" | "billing" | "claim" | "keep-legacy" | "retry" | "reconnect";
export type ConnectedAppsNotice =
  | { kind: "consent"; body: string; actions: Array<{ id: ConnectedAppsNoticeAction; label: string }> }
  | { kind: "line"; tone: "warning" | "muted"; text: string; action?: { id: ConnectedAppsNoticeAction; label: string } };

export const FLUXROUTER_BILLING_URL = FLUX_DASHBOARD_BILLING_PAGE;
const CLAIMED_NOTICE_MS = 24 * 60 * 60 * 1000;

/** The cut-off date as people read it; null when absent or unparseable. */
export function formatLegacyCutoff(value: string | null | undefined): string | null {
  if (!value) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeZone: "UTC" }).format(at);
}

function tokenErrorNotice(code: string | undefined): ConnectedAppsNotice | null {
  if (!code) return null;
  if (code === "flux_key_budget_exhausted") {
    const text = t("connectedApps.flux.tokenBudget");
    return opensPurchasePages()
      ? { kind: "line", tone: "warning", text, action: { id: "billing", label: t("connectedApps.flux.tokenBudgetButton") } }
      : { kind: "line", tone: "warning", text };
  }
  if (code === "token_taken_over") {
    return { kind: "line", tone: "warning", text: t("connectedApps.flux.takenOver"), action: { id: "reconnect", label: t("connectedApps.flux.reconnect") } };
  }
  if (code === "flux_key_blocked") return { kind: "line", tone: "warning", text: t("connectedApps.flux.tokenBlocked") };
  if (code === "flux_key_expired" || code === "flux_key_invalid" || code === "composio_no_account") {
    return { kind: "line", tone: "warning", text: t("connectedApps.flux.tokenReconnect"), action: { id: "enable-flux", label: t("connectedApps.flux.openSettings") } };
  }
  return null;
}

function conflictText(code: string | undefined, date: string | null, installationId: string | undefined): string {
  const id = installationId ?? "";
  switch (code) {
    case "account_already_claimed":
      return date ? t("connectedApps.flux.conflict.accountAlreadyClaimed", { date }) : t("connectedApps.flux.conflict.accountAlreadyClaimedNoDate");
    case "account_has_connections":
      return date ? t("connectedApps.flux.conflict.accountHasConnections", { date }) : t("connectedApps.flux.conflict.accountHasConnectionsNoDate");
    case "install_already_claimed":
      return t("connectedApps.flux.conflict.installAlreadyClaimed", { installationId: id });
    case "claims_closed":
      return t("connectedApps.flux.conflict.claimsClosed");
    default:
      return t("connectedApps.flux.conflict.other");
  }
}

/** Every connected-apps notice the panel shows, in order, from what the
 * server reported. Pure, so each branch is testable without a renderer. */
export function connectedAppsNotices(input: {
  configured: boolean;
  stale: boolean;
  mode?: "managed" | "unavailable";
  fields: ConnectorPanelFields;
  consentDismissed?: boolean;
  now?: number;
  /** False until the catalog has answered: the fields are still the empty
   * defaults, which read as the old Murage service, so nothing is said. */
  fieldsKnown?: boolean;
  /** Whether this computer could read its saved keys; false or unknown says nothing of a missing key. */
  keysReadable?: boolean;
}): ConnectedAppsNotice[] {
  const { configured, stale, fields } = input;
  if (input.fieldsKnown === false) return [];
  const now = input.now ?? Date.now();
  const migration = fields.migration;
  const date = formatLegacyCutoff(migration.legacyUntil);
  const notices: ConnectedAppsNotice[] = [];
  const tokenNotice = tokenErrorNotice(migration.tokenError);

  if (!configured) {
    if (!fields.fluxBrokerEnabled) {
      // No FluxRouter broker in this build at all: every dev run, and any
      // release where the URL constant is still empty. Offering to "enable
      // FluxRouter" here would point at a door this build does not have.
      notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.notInBuild") });
    } else if (!fields.fluxConfigured) {
      // No FluxRouter key and no key of the person's own: the panel is
      // locked (ConnectedAppsLock) and never reaches these notices, because
      // it does not fetch the catalog they are derived from. Only a remembered
      // list keeps the panel open without a key, and then the key is the reason.
      if (stale && input.keysReadable === true) notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.tokenReconnect"), action: { id: "enable-flux", label: t("connectedApps.flux.openSettings") } });
    } else if (tokenNotice) {
      notices.push(tokenNotice);
    } else {
      if (migration.state === "legacy-retired") notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.legacyRetired") });
      notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.unreachable"), action: { id: "retry", label: t("connectedApps.flux.retry") } });
    }
    return notices;
  }
  if (migration.state === "claimed" && migration.at && now - Date.parse(migration.at) < CLAIMED_NOTICE_MS) {
    notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.claimed") });
  }
  if (fields.broker === "flux") {
    notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.modeFlux") });
    // The Worker identity is gone and the apps on it did not move: they have
    // to be connected again, here, on FluxRouter.
    if (migration.state === "legacy-retired") notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.legacyRetired") });
    if (migration.accountKind === "shared") notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.shared") });
    if (fields.freeRunsRemainingToday !== null) {
      notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.freeRuns", { count: fields.freeRunsRemainingToday }) });
    }
    if (tokenNotice) notices.push(tokenNotice);
    return notices;
  }

  // The Murage Worker broker.
  if (migration.state === "moved-elsewhere") {
    notices.push({ kind: "line", tone: "warning", text: t("connectedApps.flux.movedElsewhere", { installationId: migration.installationId ?? "" }) });
    return notices;
  }
  if (migration.state === "claim-conflict") {
    notices.push({ kind: "line", tone: "warning", text: conflictText(migration.code, date, migration.installationId) });
    return notices;
  }
  if (migration.state === "offered" && !input.consentDismissed) {
    notices.push({
      kind: "consent",
      body: t("connectedApps.flux.consent"),
      actions: [
        { id: "claim", label: t("connectedApps.flux.consentButton") },
        { id: "keep-legacy", label: date ? t("connectedApps.flux.consentKeep", { date }) : t("connectedApps.flux.consentKeepNoDate") },
      ],
    });
    return notices;
  }
  if (migration.state === "pending") notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.claimPending") });
  if (!fields.fluxBrokerEnabled) {
    // This build has no FluxRouter broker at all (0.1.52 behaviour, or the
    // release constant still empty). Naming a move that cannot happen here
    // would only send people looking for a button that is not there.
    notices.push({ kind: "line", tone: "muted", text: t("connectedApps.flux.legacyPlain") });
    return notices;
  }
  notices.push({
    kind: "line",
    tone: "muted",
    text: date ? t("connectedApps.flux.legacyUntil", { date }) : t("connectedApps.flux.legacyNoDate"),
    ...(fields.fluxConfigured ? {} : { action: { id: "enable-flux" as const, label: t("connectedApps.flux.legacyConnect") } }),
  });
  if (tokenNotice) notices.push(tokenNotice);
  return notices;
}

export type ConnectorInventoryPhase = "loading" | "ready" | "error";

/** The panel's own poll for a sign-in ran out while the app was still pending:
 * end the wait as an expired link (the row already says "Authorization
 * expired. Try again.") instead of stopping silently on a spinner. */
export function expirePendingSignIn(
  status: Record<string, ConnectorStatus>,
  slug: string,
): Record<string, ConnectorStatus> {
  const current = status[slug];
  if (!current || current.connected || !current.pending) return status;
  return { ...status, [slug]: { ...current, pending: false, status: "EXPIRED" } };
}

/** The inventory without one disconnected account, as soon as the server says
 * it is gone, so a remembered "connected" never outlives it (the copy kept
 * for the next launch is rewritten from this). */
export function withoutAccount(
  status: Record<string, ConnectorStatus>,
  slug: string,
  accountId: string,
): Record<string, ConnectorStatus> {
  const current = status[slug];
  if (!current) return status;
  const accounts = (current.accounts ?? []).filter((account) => account.id !== accountId);
  const active = accounts.find((account) => /^active$/i.test(account.status));
  const pending = accounts.find((account) => /^(initiated|initializing|pending)$/i.test(account.status));
  if (!accounts.length) {
    const { [slug]: _gone, ...rest } = status;
    return rest;
  }
  return {
    ...status,
    [slug]: { connected: Boolean(active), pending: Boolean(pending), status: (active ?? pending ?? accounts[0]).status, accounts },
  };
}

/** A remembered inventory, from this window or from disk, is usable: the
 * panel opens ready (and quietly refreshes) rather than "Checking…" with
 * every action disabled until the broker answers. */
export function initialInventoryPhase(moduleCache: unknown | null, remembered: unknown | null): ConnectorInventoryPhase {
  return moduleCache !== null || remembered !== null ? "ready" : "loading";
}

/** Where the phase lands after an inventory answer. An answer that does not
 * know (an unreadable store, a broker that has not answered) only blocks the
 * panel when there is nothing remembered to show. */
export function inventoryPhaseAfterAnswer(input: { authoritative: boolean; hasRemembered: boolean }): ConnectorInventoryPhase {
  return input.authoritative || input.hasRemembered ? "ready" : "error";
}

/** What the primary connector button does. A pending authorization continues
 * with its retained URL or only re-checks status; every other click, for the
 * first account as well as another one, opens the label form before any
 * authorization request is sent. Adapted from OpenMausBot PR #758 (merge
 * 86b19df10a0aaebdc66f9da41c46f42d26dd3843, Apache-2.0). */
export function connectorPrimaryAction(state: { pending?: boolean; pendingUrl?: string }): "continue" | "check-status" | "label-account" {
  if (state.pending) return state.pendingUrl ? "continue" : "check-status";
  return "label-account";
}

/**
 * THE LABEL FORM'S STATE, AS ONE VALUE (#758).
 *
 * Which row's label form is open, the label it opens with, and the account a
 * Reconnect replaces. Every way the form opens or closes is an event here, so
 * the rule is one function a test can drive: a new account (the first one
 * included) opens the form empty, a Reconnect opens it with that account's
 * label and remembers that account for that row only, and every close drops
 * the replaced account. `opened` changes on every opening, so the form starts
 * again from its label each time.
 */
export interface ConnectorLabelFormState {
  slug: string | null;
  initial: string;
  reconnect: { slug: string; accountId: string } | null;
  opened: number;
}

export type ConnectorLabelFormEvent =
  /** The row's primary button chose "label-account": opens the form, or closes it when it is already open there. */
  | { type: "label-account"; slug: string }
  /** A Reconnect on one account: the form opens with that account's label. */
  | { type: "reconnect"; slug: string; accountId: string; alias?: string }
  /** The server said this app needs a label after all: the form opens again, empty. */
  | { type: "needs-label"; slug: string }
  /** Cancel on one row's form. */
  | { type: "cancel"; slug: string }
  /** The sign-in started, or the button did something other than labelling. */
  | { type: "close" };

export const CLOSED_LABEL_FORM: ConnectorLabelFormState = { slug: null, initial: "", reconnect: null, opened: 0 };

export function connectorLabelFormAfter(state: ConnectorLabelFormState, event: ConnectorLabelFormEvent): ConnectorLabelFormState {
  const open = (slug: string, initial: string, reconnect: ConnectorLabelFormState["reconnect"]) =>
    ({ slug, initial, reconnect, opened: state.opened + 1 });
  switch (event.type) {
    case "label-account":
      return state.slug === event.slug
        ? { ...state, slug: null, initial: "", reconnect: null }
        : open(event.slug, "", null);
    case "reconnect":
      return open(event.slug, event.alias ?? "", { slug: event.slug, accountId: event.accountId });
    case "needs-label":
      return open(event.slug, "", null);
    case "cancel":
      return {
        ...state,
        slug: state.slug === event.slug ? null : state.slug,
        initial: "",
        reconnect: state.reconnect?.slug === event.slug ? null : state.reconnect,
      };
    case "close":
      return { ...state, slug: null, initial: "", reconnect: null };
  }
}

/** What the authorize request carries for a label confirmed on `slug`'s form:
 *  the label, and the replaced account only when the form was opened by that
 *  row's Reconnect. */
export function connectorAuthorizeBody(
  state: ConnectorLabelFormState,
  slug: string,
  alias: ConfirmedConnectLabel,
): { alias: ConfirmedConnectLabel; reconnect?: string } {
  return state.reconnect?.slug === slug ? { alias, reconnect: state.reconnect.accountId } : { alias };
}

/** The label form's hint and the field's accessible name: a Reconnect, an
 *  additional account and the first account are each worded for what they are. */
export function connectorLabelFormCopy(input: { service: string; hasAccounts: boolean; reconnecting: boolean }): { hint: string; label: string } {
  return {
    hint: input.reconnecting
      ? "Confirm the label for the account you are reconnecting, then sign in again."
      : input.hasAccounts ? t("connectedApps.alias.anotherHint") : t("connectedApps.alias.firstHint"),
    label: input.hasAccounts
      ? t("connectedApps.alias.anotherLabel", { service: input.service })
      : t("connectedApps.alias.firstLabel", { service: input.service }),
  };
}

export function connectorActionLabel(
  phase: ConnectorInventoryPhase,
  state: { busy: boolean; included: boolean; canContinue: boolean; pending?: boolean; hasAccounts: boolean; failed: boolean },
) {
  if (state.busy) return null;
  if (state.included) return "Included";
  if (phase === "loading") return "Checking…";
  if (phase === "error") return "Unavailable";
  if (state.canContinue) return "Continue";
  if (state.pending) return "Check status";
  if (state.hasAccounts) return "Add account";
  if (state.failed) return "Retry";
  return "Connect";
}

export function connectedInventoryCopy(phase: ConnectorInventoryPhase) {
  if (phase === "loading") return {
    title: "Checking connected apps…",
    description: "Your accounts will appear here as soon as the secure connection check finishes.",
  };
  if (phase === "error") return {
    title: "Couldn’t load connected apps",
    description: "Retry the connection check before adding another account.",
  };
  return {
    title: "No connected apps yet",
    description: "Connect an app from Marketplace and it will appear here.",
  };
}

export function mergeCurrentConnectorStatus(
  current: Record<string, ConnectorStatus>,
  incoming: Record<string, ConnectorStatus>,
  latestGenerations: ReadonlyMap<string, number>,
  requestGenerations: ReadonlyMap<string, number>,
) {
  const next = { ...current };
  for (const [slug, state] of Object.entries(incoming)) {
    if ((latestGenerations.get(slug) ?? 0) !== (requestGenerations.get(slug) ?? 0)) continue;
    next[slug] = state;
  }
  return next;
}

export function mergeCompleteConnectorStatus(
  current: Record<string, ConnectorStatus>,
  incoming: Record<string, ConnectorStatus>,
  latestGenerations: ReadonlyMap<string, number>,
  requestGenerations: ReadonlyMap<string, number>,
  /** Did the server actually KNOW the full picture? A response sent while the
   * credential store was unreadable carries no information about what is
   * connected, so it must not be allowed to clear anything — an empty list
   * from an ignorant server is exactly how a connected app became a Connect
   * button. Disconnection still shows up on the next authoritative answer. */
  authoritative = true,
) {
  const next = { ...current };
  if (!authoritative) return mergeCurrentConnectorStatus(next, incoming, latestGenerations, requestGenerations);
  for (const [slug, state] of Object.entries(current)) {
    if (incoming[slug]) continue;
    if (!state.connected && !state.accounts?.length) continue;
    if ((latestGenerations.get(slug) ?? 0) !== (requestGenerations.get(slug) ?? 0)) continue;
    next[slug] = { connected: false, pending: false, status: "not_connected", accounts: [] };
  }
  return mergeCurrentConnectorStatus(next, incoming, latestGenerations, requestGenerations);
}

export function onlyLatestConnectorResponses(
  incoming: Record<string, ConnectorStatus>,
  latestRequests: ReadonlyMap<string, number>,
  requestIds: ReadonlyMap<string, number>,
) {
  return Object.fromEntries(
    Object.entries(incoming).filter(
      ([slug]) => (latestRequests.get(slug) ?? 0) === (requestIds.get(slug) ?? 0),
    ),
  );
}

function ServiceIcon({ card }: { card: ToolkitCard }) {
  // 0 = official logo, 1 = favicon by domain, 2 = monogram
  const [stage, setStage] = useState(card.logo ? 0 : card.domain ? 1 : 2);
  if (stage === 0 && card.logo) {
    return <img src={card.logo} alt="" loading="lazy" className="size-11 rounded-xl object-contain" onError={() => setStage(1)} />;
  }
  if (stage === 1 && card.domain) {
    return (
      <img
        src={`https://www.google.com/s2/favicons?domain=${card.domain}&sz=64`}
        alt=""
        loading="lazy"
        className="size-11 rounded-xl object-contain"
        onError={() => setStage(2)}
      />
    );
  }
  return (
    <div className={`flex size-11 items-center justify-center rounded-xl ${ON_CARD.tile} text-[15px] font-semibold text-ink-secondary`}>
      {card.label.slice(0, 1).toUpperCase()}
    </div>
  );
}

const CACHED_CATALOG_ERROR = "connectedApps.cachedCatalogError";

/** Only modal callers attach to the layer. An embedded panel must leave Settings' layer alone. */
function PluginsModal({ children, dialogRef, lockState, close }: {
  children: ReactNode; dialogRef: RefObject<HTMLDivElement | null>; lockState: string; close: () => void;
}) {
  const layer = useLayerContainer(dialogRef, {
    onEscape: close,
    initialFocus: lockState === "locked" ? "[data-connected-apps-lock-primary]" : "input",
  });
  useEffect(() => {
    if (lockState === "unknown" || !layer?.active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const active = document.activeElement;
    const parked = !active || active === document.body || active === dialog || active === dialog.querySelector('[aria-label="Close connected apps"]');
    if (!parked) return;
    (dialog.querySelector<HTMLElement>("[data-connected-apps-lock-primary]")
      ?? dialog.querySelector<HTMLElement>('input[aria-label="Search apps"]'))?.focus();
  }, [lockState, layer, dialogRef]);
  return <LayerSurface><div
    className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
    onMouseDown={(event) => event.target === event.currentTarget && close()}
  >{children}</div></LayerSurface>;
}

export function PluginsPanel({ embedded = false, readOnly = false }: { embedded?: boolean; readOnly?: boolean } = {}) {
  const { state, dispatch } = useStore();
  const detectedDesktop = useDesktopSurface();
  const desktop = readOnly ? false : detectedDesktop;
  const tabsId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  // Which half of the dialog is showing: the Composio marketplace, or the
  // person's own MCP commands. Two different things behind one door.
  // Settings > Connected apps can ask for the MCP half directly.
  const [surface, setSurface] = useState<"apps" | "mcp">(() => (!embedded && state.pluginsSurface === "mcp" && desktop === true ? "mcp" : "apps"));
  // Featured apps: the curated set plus the most used, from the copy on disk.
  // Nothing is carried over from an earlier open: the backend may have
  // changed since, and the server's held copy answers in milliseconds.
  const [cards, setCards] = useState<ToolkitCard[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogAnswer | null>(null);
  const [knownApps, setKnownApps] = useState<Record<string, ToolkitCard>>(() => inventoryApps);
  const [searchResults, setSearchResults] = useState<{ query: string; items: ToolkitCard[]; total: number; loading: boolean; partial?: boolean; failed?: boolean }>({ query: "", items: [], total: 0, loading: false });
  const [browseAll, setBrowseAll] = useState(false);
  const [allApps, setAllApps] = useState<{ items: ToolkitCard[]; next: string | null; total: number | null; loading: boolean; done: boolean; failed?: boolean }>({ items: [], next: null, total: null, loading: false, done: false });
  const [twoColumns, setTwoColumns] = useState(() => typeof matchMedia === "function" && matchMedia("(min-width: 768px)").matches);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [configured, setConfigured] = useState(true);
  const [mode, setMode] = useState<"managed" | "unavailable">("unavailable");
  // Which broker holds these apps, and where this install is in the move from
  // Murage's own service to FluxRouter. Every connector response carries it.
  const [panelFields, setPanelFields] = useState<ConnectorPanelFields>(EMPTY_CONNECTOR_PANEL_FIELDS);
  const [panelFieldsKnown, setPanelFieldsKnown] = useState(false);
  const [consentDismissed, setConsentDismissed] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [admission, setAdmission] = useState(cachedConnectedAppsAdmission);
  const [admissionNow, setAdmissionNow] = useState(Date.now);
  useEffect(() => subscribeConnectedAppsAdmission(setAdmission), []);
  useEffect(() => {
    if (!admission?.retryAt || admission.retryAt <= Date.now()) return;
    const timer = setInterval(() => { const now = Date.now(); setAdmissionNow(now); if (now >= admission.retryAt!) clearInterval(timer); }, 1000);
    return () => clearInterval(timer);
  }, [admission?.retryAt]);
  const retryTime = connectedAppsAdmissionTime(admission, admissionNow);
  const admissionHeld = retryTime !== null;
  const recoveryMessage = connectedAppsRecoveryMessage(admission);
  /** the last inventory answer said the credential store could not be read */
  const [storeUnreadable, setStoreUnreadable] = useState(isCredentialStoreUnreadable);
  // Paint what we last knew before any request goes out: the module cache if
  // this window already fetched, otherwise the inventory saved on disk. An
  // empty panel is never the first thing a connected user sees.
  const [status, setStatus] = useState<Record<string, ConnectorStatus>>(
    () => cachedConnectorStatus ?? readCachedInventory()?.services ?? {},
  );
  /** true when what is on screen is remembered rather than confirmed */
  // Whatever is painted before this mount's first answer is remembered, never confirmed: the owner may have changed in
  // this process since the module list was fetched, and only the server's scope can say.
  const [stale, setStale] = useState(
    () => cachedConnectorStatus !== null || isRememberedUnconfirmed(),
  );
  const [pendingUrls, setPendingUrls] = useState<Record<string, string>>({});
  /** the open label form, and the account a Reconnect replaces while it is open */
  const [labelForm, setLabelForm] = useState<ConnectorLabelFormState>(() => state.pluginReconnect?.accountId
    ? connectorLabelFormAfter(CLOSED_LABEL_FORM, { type: "reconnect", slug: state.pluginReconnect.slug, accountId: state.pluginReconnect.accountId, alias: state.pluginReconnect.alias })
    : CLOSED_LABEL_FORM);
  const labelFormEvent = (event: ConnectorLabelFormEvent) => setLabelForm((current) => connectorLabelFormAfter(current, event));
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [inventoryPhase, setInventoryPhase] = useState<ConnectorInventoryPhase>(
    () => initialInventoryPhase(cachedConnectorStatus, readCachedInventory()),
  );
  /** the server answered from what it last knew and is refreshing it */
  const [inventoryFailure, setInventoryFailure] = useState<string>();
  const [revalidating, setRevalidating] = useState(false);
  const revalidateTimer = useRef<{ tries: number; timer?: ReturnType<typeof setTimeout> }>({ tries: 0 });
  useEffect(() => () => clearTimeout(revalidateTimer.current.timer), []);
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(state.pluginReconnect?.slug ?? "");
  const [tab, setTab] = useState<"marketplace" | "connected">(readOnly ? "connected" : "marketplace");

  const pollTimers = useRef(new Map<string, ReturnType<typeof setInterval>>());
  const statusGenerations = useRef(new Map<string, number>());
  const latestStatusRequests = useRef(new Map<string, number>());

  const refreshStatus = useCallback((slugs: string[]): Promise<Record<string, ConnectorStatus>> => {
    if (!slugs.length) return Promise.resolve({});
    const requestGenerations = new Map(slugs.map((slug) => [slug, statusGenerations.current.get(slug) ?? 0]));
    const requestIds = new Map(slugs.map((slug) => {
      const requestId = (latestStatusRequests.current.get(slug) ?? 0) + 1;
      latestStatusRequests.current.set(slug, requestId);
      return [slug, requestId];
    }));
    return api(`/api/connectors?services=${slugs.join(",")}`)
      .then((r) => {
        rememberConnectedAppsAdmission(r.admission);
        if (r.credentialStore === "unavailable") {
          setStale(true);
          setInventoryPhase("error");
          const advice = credentialStoreCauseAdvice(typeof r.credentialStoreCause === "string" ? r.credentialStoreCause : "");
          throw new Error(`Connection status could not be checked because the credential store is unavailable. ${advice ? `${advice} ` : ""}Showing the previous account status.`);
        }
        const services = onlyLatestConnectorResponses(
          r.services ?? {},
          latestStatusRequests.current,
          requestIds,
        );
        // A one-service OAuth poll must not erase every other app's state.
        // A request that began before Connect must also not erase the newer
        // local INITIATED state when its stale not_connected result arrives.
        setStatus((current) => mergeCurrentConnectorStatus(
          current,
          services,
          statusGenerations.current,
          requestGenerations,
        ));
        for (const [slug, state] of Object.entries(services)) {
          const isCurrent = (statusGenerations.current.get(slug) ?? 0) === (requestGenerations.get(slug) ?? 0);
          if (isCurrent && state.connected && !state.pending) setPendingUrls((current) => {
            if (!current[slug]) return current;
            const next = { ...current };
            delete next[slug];
            return next;
          });
        }
        return services;
      })
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
        return {};
      });
  }, []);

  const backendWait = useRef<{ tries: number; timer?: ReturnType<typeof setTimeout> }>({ tries: 0 });
  const refreshConnectedStatusRef = useRef<((force?: boolean, serverForce?: boolean, ownerClick?: boolean) => Promise<Record<string, ConnectorStatus>>) | null>(null);
  useEffect(() => () => clearTimeout(backendWait.current.timer), []);
  const refreshConnectedStatus = useCallback((force = false, serverForce = force, ownerClick = false): Promise<Record<string, ConnectorStatus>> => {
    const requestGenerations = new Map(statusGenerations.current);
    setRefreshing(true);
    return preloadConnectedApps(force, serverForce, ownerClick)
      .then(({ services, authoritative, backendReady, apps, panel, failure, revalidating: stillRefreshing }) => {
        setInventoryFailure(failure);
        if (panel) {
          setPanelFields(connectorPanelFieldsFrom(panel));
          setPanelFieldsKnown(true);
          setConfigured(panel.configured);
        }
        if (apps) setKnownApps((current) => ({ ...current, ...apps }));
        clearTimeout(backendWait.current.timer);
        if (backendReady === false && !panel?.migration.tokenError && backendWait.current.tries < BACKEND_WAIT_TRIES) {
          // Asked too early, just after a launch or an update: keep saying
          // "Checking" and ask again, rather than painting "No connected apps
          // yet" and a Connect button on apps that are connected.
          backendWait.current.tries++;
          setInventoryPhase("loading");
          backendWait.current.timer = setTimeout(() => void refreshConnectedStatusRef.current?.(true), BACKEND_WAIT_MS);
          return services;
        }
        if (backendReady !== false) backendWait.current.tries = 0;
        setStale(!authoritative || stillRefreshing === true);
        setInventoryPhase(inventoryPhaseAfterAnswer({
          authoritative,
          hasRemembered: Object.keys(statusRef.current).length > 0 || readCachedInventory() !== null,
        }));
        // The server's last-known list is on screen; ask again shortly for
        // the checked one instead of leaving the panel to guess.
        clearTimeout(revalidateTimer.current.timer);
        setRevalidating(stillRefreshing === true);
        if (stillRefreshing === true && revalidateTimer.current.tries < REVALIDATE_POLLS) {
          revalidateTimer.current.tries += 1;
          revalidateTimer.current.timer = setTimeout(() => {
            void refreshConnectedStatusRef.current?.(true, false);
          }, REVALIDATE_POLL_MS);
        } else if (stillRefreshing !== true) {
          revalidateTimer.current.tries = 0;
        }
        setStatus((current) => mergeCompleteConnectorStatus(
          current,
          services,
          statusGenerations.current,
          requestGenerations,
          authoritative,
        ));
        for (const [slug, state] of Object.entries(services)) {
          const isCurrent = (statusGenerations.current.get(slug) ?? 0) === (requestGenerations.get(slug) ?? 0);
          if (isCurrent && state.connected && !state.pending) setPendingUrls((current) => {
            if (!current[slug]) return current;
            const next = { ...current };
            delete next[slug];
            return next;
          });
        }
        return services;
      })
      .finally(() => setRefreshing(false));
  }, []);

  refreshConnectedStatusRef.current = refreshConnectedStatus;

  const loadConnectionInventory = useCallback((force = false, ownerClick = false) => {
    const hadCachedInventory = cachedConnectorStatus !== null;
    if (!hadCachedInventory) setInventoryPhase("loading");
    setError(null);
    return refreshConnectedStatus(force, force, ownerClick)
      .catch((cause) => {
        if (!hadCachedInventory) setInventoryPhase("error");
        setError(cause instanceof Error ? cause.message : String(cause));
        return {};
      });
  }, [refreshConnectedStatus]);

  useEffect(() => () => {
    for (const timer of pollTimers.current.values()) clearInterval(timer);
    pollTimers.current.clear();
  }, []);

  const notices = connectedAppsNotices({ configured, stale, mode, fields: panelFields, consentDismissed, fieldsKnown: panelFieldsKnown, keysReadable: !isCredentialStoreUnreadable() });

  // Locked until a FluxRouter key or a Composio key of the person's own
  // exists. Decided from what GET /api/config already told the store, never
  // from a connector response: the locked panel sends no connector request
  // at all, and the config frame flips it open the moment a key is saved.
  const lockState = readOnly ? "unlocked" : connectedAppsLockState(state.config, { stale: stale || storeUnreadable });
  const locked = lockState === "locked";

  /** The lock's one button: Settings → Models, cursor in the Flux key field. */
  const addFluxKey = useCallback(() => {
    dispatch({ type: "togglePlugins", open: false });
    dispatch({ type: "toggleAppSettings", open: true, section: "models" });
    focusSettingsField(FLUX_KEY_FIELD_SELECTOR);
  }, [dispatch]);

  /** What each notice's button does. Moving connected apps is the only one
   * that changes anything, and it runs in the main process (it holds the
   * credentials); the rest just open the right settings section. */
  const loadCatalogRef = useRef<((retry?: boolean) => Promise<void>) | null>(null);
  const runNoticeAction = useCallback((action: ConnectedAppsNoticeAction) => {
    if (readOnly && action !== "retry") return;
    if (admissionHeld && (action === "reconnect" || action === "claim")) return;
    if (action === "reconnect") {
      const reconnect = (recoveryMessage ? undefined : window.muragebox?.reconnectConnectedApps)
        ?? (() => api("/api/connectors/recovery/retry", { method: "POST" }));
      setError(null);
      void reconnect()
        .then((result) => {
          if (result.outcome === "held" || result.outcome === "deferred" || !result.reconnected) {
            if (result.outcome) rememberConnectedAppsAdmission({ ...result, outcome: result.outcome, reason: result.reason ?? "upstream_unavailable" });
            if (result.outcome !== "completed" || !recoveryMessage) {
              if (!result.retryAt && !recoveryMessage) setError("Murage couldn't reconnect. Check your Flux Router sign-in in Settings and try again.");
              void loadCatalogRef.current?.();
              return;
            }
          }
          return Promise.all([loadCatalogRef.current?.(true), loadConnectionInventory(true)]);
        })
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
      return;
    }
    if (action === "retry") {
      void loadCatalogRef.current?.(true);
      void loadConnectionInventory(true, true);
      return;
    }
    if (action === "billing") {
      // the system browser on desktop, Cloud and phone (a blank tab opened first in a plain browser, no opener): the billing page
      // goes through Flux sign-in (shared/flux-links.ts), and a raw window.open answered nothing on Cloud and phone.
      void openPurchasePage(() => openExternalPage(FLUXROUTER_BILLING_URL, t("modelSignIn.error.browser")))
        .catch(() => setError(t("modelSignIn.error.browser")));
      return;
    }
    if (action === "keep-legacy") {
      setConsentDismissed(true);
      return;
    }
    if (action === "claim") {
      const claimLegacy = window.muragebox?.claimLegacyComposio;
      if (!claimLegacy) return;
      setClaiming(true);
      setError(null);
      void claimLegacy()
        .then((state) => {
          if (state.outcome === "held" || state.outcome === "deferred") {
            rememberConnectedAppsAdmission({ ...state, outcome: state.outcome, reason: state.reason ?? "upstream_unavailable" });
            return;
          }
          setPanelFields((previous) => ({ ...previous, migration: { ...previous.migration, ...migrationFromClaim(state, previous.migration.legacyUntil) } }));
          void loadConnectionInventory(true);
        })
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setClaiming(false));
      return;
    }
    dispatch({ type: "togglePlugins", open: false });
    // "enable-flux" lands on Models, where FluxRouter lives; "open-settings"
    // lands on Connected apps. They used to open whichever section was open
    // last.
    dispatch({ type: "toggleAppSettings", open: true, section: action === "enable-flux" ? "models" : "connections" });
  }, [dispatch, loadConnectionInventory, readOnly, admissionHeld, recoveryMessage]);

  const catalogRetry = useRef<{ tries: number; timer?: ReturnType<typeof setTimeout> }>({ tries: 0 });
  // Only the newest catalog request may paint, and only while mounted.
  const catalogRequest = useRef(0);
  const catalogAnswered = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** Ask for the catalog; `retry` is the notice's Retry button. */
  const loadCatalog = useCallback((retry = false): Promise<void> => {
    clearTimeout(catalogRetry.current.timer);
    if (retry) catalogRetry.current.tries = 0;
    const request = ++catalogRequest.current;
    return api(`/api/connectors/catalog${retry ? "?retry=1" : ""}`)
      .then((r) => {
        if (!mounted.current || request !== catalogRequest.current) return;
        catalogAnswered.current = true;
        setError((current) => current === CACHED_CATALOG_ERROR ? null : current);
        const answer = catalogAnswerFrom(r);
        setCards(r.cards ?? []);
        setCatalog(answer);
        setConfigured(Boolean(r.configured));
        setMode(r.mode ?? "unavailable");
        rememberConnectedAppsAdmission(r.admission);
        setPanelFields(connectorPanelFieldsFrom(r));
        setPanelFieldsKnown(true);
        // Still walking, or a stale copy being checked: ask again shortly.
        // The server's walk may take up to 45 seconds: keep asking past it.
        if (answer.revalidating && catalogRetry.current.tries < CATALOG_POLLS) {
          catalogRetry.current.tries++;
          catalogRetry.current.timer = setTimeout(() => void loadCatalog(), CATALOG_POLL_MS);
        }
      })
      .catch((e) => {
        if (mounted.current && request === catalogRequest.current) setError(e instanceof Error ? e.message : String(e));
      });
  }, []);

  loadCatalogRef.current = loadCatalog;

  // Connected apps that cannot be reached are asked again without anyone
  // pressing anything: when the network returns, when the window wakes, and
  // every 20 seconds while the line is up.
  useEffect(() => {
    if (lockState !== "unlocked" || configured) return;
    const again = () => {
      void loadCatalogRef.current?.();
      void refreshConnectedStatusRef.current?.(true, false);
    };
    const wake = () => { if (document.visibilityState !== "hidden") again(); };
    window.addEventListener("online", again);
    document.addEventListener("visibilitychange", wake);
    const timer = setInterval(again, RECOVERY_POLL_MS);
    return () => {
      window.removeEventListener("online", again);
      document.removeEventListener("visibilitychange", wake);
      clearInterval(timer);
    };
  }, [lockState, configured]);

  useEffect(() => {
    if (inventoryPhase !== "ready") return;
    rememberConnectedApps(status, !stale);
  }, [inventoryPhase, stale, status]);

  // Locked, or not yet known: no catalog, no inventory. The only thing the
  // panel does is listen for the app's own warm-up request, already in
  // flight, so an unreadable credential store still shows the remembered
  // inventory instead of the lock.
  useEffect(() => {
    if (lockState === "unlocked") return;
    let alive = true;
    void pendingConnectedApps()?.then(() => {
      if (alive) setStoreUnreadable(isCredentialStoreUnreadable());
    });
    return () => {
      alive = false;
    };
  }, [lockState]);

  useEffect(() => {
    if (lockState !== "unlocked") return;
    let alive = true;
    void loadConnectionInventory();
    // First paint: whatever the server holds on disk, before any readiness
    // probe; then the checked answer, asked again while it revalidates.
    const firstRequest = catalogRequest.current;
    api("/api/connectors/catalog/cached")
      .then((r) => {
        // only while the checked answer has not arrived
        if (!alive || !r?.held || catalogRequest.current !== firstRequest || catalogAnswered.current) return;
        setCards(r.cards ?? []);
        setCatalog({ ...catalogAnswerFrom(r), allApps: false });
      })
      .catch(() => {
        // The checked request still runs; a late cache failure must not
        // replace its result or an unrelated action error.
        if (alive && !catalogAnswered.current) setError((current) => current || CACHED_CATALOG_ERROR);
      });
    void loadCatalog();
    return () => {
      alive = false;
      clearTimeout(catalogRetry.current.timer);
    };
  }, [lockState, loadConnectionInventory, loadCatalog]);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia("(min-width: 768px)");
    const change = () => setTwoColumns(query.matches);
    query.addEventListener?.("change", change);
    return () => query.removeEventListener?.("change", change);
  }, []);

  // Typing searches the whole catalog (the service, or the copy on this
  // computer when the service does not search), after a short pause.
  const query = search.trim();
  const searchAgain = `${catalog?.source ?? ""}:${catalog?.total ?? ""}`;
  useEffect(() => {
    if (lockState !== "unlocked" || tab !== "marketplace" || !query) {
      setSearchResults((current) => current.query || current.loading ? { query: "", items: [], total: 0, loading: false } : current);
      return;
    }
    let alive = true;
    setSearchResults((current) => ({ ...current, query, loading: true }));
    const timer = setTimeout(() => {
      api(`/api/connectors/catalog/search?q=${encodeURIComponent(query)}`)
        .then((r) => {
          if (!alive) return;
          const items: ToolkitCard[] = Array.isArray(r?.items) ? r.items : [];
          // A search over the featured apps only (the full list is still
          // loading, or the service could not answer) says so.
          setSearchResults({ query, items, total: typeof r?.total === "number" ? r.total : items.length, loading: false, partial: r?.source === "curated" || typeof r?.reason === "string" });
          setKnownApps((current) => ({ ...current, ...Object.fromEntries(items.map((item) => [item.slug, item])) }));
        })
        .catch(() => {
          if (alive) setSearchResults({ query, items: [], total: 0, loading: false, failed: true });
        });
    }, 220);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // asked again when the catalog itself changes (a walk finished, a Retry)
  }, [lockState, tab, query, searchAgain]);

  // One page request at a time, decided outside any state updater (an
  // updater may run twice in development and must not send requests).
  const allAppsRef = useRef(allApps);
  allAppsRef.current = allApps;
  const allAppsLoading = useRef(false);
  const loadMoreApps = useCallback(() => {
    const current = allAppsRef.current;
    if (allAppsLoading.current || current.done) return;
    allAppsLoading.current = true;
    setAllApps((latest) => ({ ...latest, loading: true }));
    const cursor = current.next;
    api(`/api/connectors/catalog/page?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
      .then((r) => {
        const items: ToolkitCard[] = Array.isArray(r?.items) ? r.items : [];
        if (r?.source === "curated") {
          // Not the whole catalog yet: show why, never a short list as "all".
          setAllApps((latest) => ({ ...latest, loading: false, done: true, failed: true }));
          return;
        }
        setAllApps((latest) => {
          const held = new Set(latest.items.map((item) => item.slug));
          // A cursor that did not move ends the list rather than looping.
          const next = typeof r?.nextCursor === "string" && r.nextCursor !== cursor ? r.nextCursor : null;
          return {
            items: [...latest.items, ...items.filter((item) => !held.has(item.slug))],
            next,
            total: typeof r?.total === "number" ? r.total : latest.total,
            loading: false,
            done: next === null,
          };
        });
      })
      .catch((cause) => {
        // Stop asking on every scroll; "Featured" then "Browse all" asks again.
        setAllApps((latest) => ({ ...latest, loading: false, done: true, failed: true }));
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        allAppsLoading.current = false;
      });
  }, []);

  // A finished walk or a Retry starts All apps again from the top.
  useEffect(() => {
    setAllApps((current) => current.failed ? { items: [], next: null, total: null, loading: false, done: false } : current);
  }, [searchAgain]);

  useEffect(() => {
    if (browseAll && !allApps.items.length && !allApps.done) loadMoreApps();
  }, [browseAll, allApps.items.length, allApps.done, loadMoreApps]);

  const openConnectUrl = async (url: string) => {
    // If a popup blocker rejects the first asynchronous open, the visible
    // Continue button retries from a direct user gesture using the URL
    // retained in pendingUrls.
    await openExternalPage(url, "Your browser blocked the connection page. Click Continue to open it.");
  };

  const startPolling = (slug: string) => {
    const old = pollTimers.current.get(slug);
    if (old) clearInterval(old);
    let tries = 0;
    const timer = setInterval(() => {
      void refreshStatus([slug]).then((services) => {
        const state = services[slug];
        const ended = (state?.connected && !state.pending) || (state?.status && /^(expired|failed)$/i.test(state.status));
        if (++tries >= PANEL_SIGN_IN_POLLS || ended) {
          clearInterval(timer);
          pollTimers.current.delete(slug);
          // Out of budget with the sign-in still unfinished: say so.
          if (!ended) {
            setStatus((current) => expirePendingSignIn(current, slug));
            setPendingUrls((current) => {
              if (!current[slug]) return current;
              const next = { ...current };
              delete next[slug];
              return next;
            });
          }
        }
      });
    }, 5000);
    pollTimers.current.set(slug, timer);
  };

  /** Starts a sign-in. Only the label form's confirmed label fits `body`. */
  const connect = async (slug: string, body: { alias: ConfirmedConnectLabel; reconnect?: string }) => {
    if (desktop !== true) return;
    statusGenerations.current.set(slug, (statusGenerations.current.get(slug) ?? 0) + 1);
    setBusySlug(slug);
    setError(null);
    try {
      const { url } = await api(`/api/connectors/${slug}/authorize`, { method: "POST", body: JSON.stringify(body) });
      setPendingUrls((current) => ({ ...current, [slug]: url }));
      setStatus((current) => ({
        ...current,
        [slug]: {
          ...current[slug],
          connected: current[slug]?.connected ?? false,
          pending: true,
          status: "INITIATED",
        },
      }));
      labelFormEvent({ type: "close" });
      startPolling(slug);
      await openConnectUrl(url);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (requiresAccountAlias(message)) {
        // Recover gracefully if an existing account was discovered after the
        // button rendered. Show the label field and refresh only this app.
        labelFormEvent({ type: "needs-label", slug });
        setError("This app already has an account. Add a label such as work or personal to connect another.");
        void refreshStatus([slug]);
      } else {
        setError(message);
      }
    } finally {
      setBusySlug(null);
    }
  };

  /** Close the label form without authorizing and return focus to its button. */
  const cancelAlias = (slug: string) => {
    dialogRef.current?.querySelector<HTMLButtonElement>(`[data-connector-action="${CSS.escape(slug)}"]`)?.focus();
    labelFormEvent({ type: "cancel", slug });
  };

  const disconnectAccount = (slug: string, accountId: string) => {
    if (desktop !== true) return;
    setError(null);
    setBusySlug(slug);
    api(`/api/connectors/${slug}/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" })
      .then(() => {
        const next = withoutAccount(statusRef.current, slug, accountId);
        writeCachedInventory(next, Date.now());
        setStatus(next);
        return refreshStatus([slug]);
      })
      .catch((e) => setError(disconnectFailureSentence(e?.status)))
      .finally(() => setBusySlug(null));
  };

  // Marketplace: featured apps, or the whole catalog's matches while typing
  // (featured matches show at once while the search is on its way). The
  // Connected tab is built from the inventory, never from loaded cards.
  const featuredMatches = (cards ?? []).filter((card) => matchesSearch(card, query));
  const heldSlugs = new Set(Object.entries(status).filter(([slug, state]) => isConnection(slug, state)).map(([slug]) => slug));
  const visible = tab === "connected"
    ? connectedCards(status, [knownApps, cards, allApps.items, searchResults.items]).filter((card) => matchesSearch(card, query))
    : collapseDuplicateCards(query
      ? (searchResults.query === query && !searchResults.loading ? searchResults.items : featuredMatches)
      : cards ?? [], heldSlugs, Object.values(knownApps));
  const allAppsShown = collapseDuplicateCards(allApps.items, heldSlugs, Object.values(knownApps));
  const browsing = tab === "marketplace" && browseAll && !query && catalog?.allApps === true;
  const columns = twoColumns ? 2 : 1;
  const connectedSummary = connectedTabSummary(status);
  const connectedCount = connectedSummary.ready;
  const browseAllParts = appCountParts(catalog?.total);
  const notice = catalogNotice({ source: catalog?.source, reason: catalog?.reason, detail: catalog?.detail });
  const connectedEmptyCopy = connectedInventoryCopy(inventoryPhase);
  const close = () => dispatch({ type: "togglePlugins", open: false });

  const appRow = (card: ToolkitCard) => {
              const serviceStatus = status[card.slug];
              const pending = serviceStatus?.pending;
              const failed = serviceStatus?.status && /^(expired|failed)$/i.test(serviceStatus.status);
              const accounts = serviceStatus?.accounts ?? [];
              // connected with no accounts and nothing in flight = a no-auth
              // toolkit: there is no OAuth to run, so "Connect" would mint a
              // pointless authorize. It ships included.
              const included = card.noAuth === true
                || (serviceStatus?.connected === true && !accounts.length && !pending && !failed);
              const addingAccount = labelForm.slug === card.slug && !pending;
              const busy = busySlug === card.slug;
              return (
                <div
                  key={card.slug}
                  className="min-h-[88px] border-b border-hairline/35 px-1 py-4"
                >
                  <div className="flex items-center gap-3">
                    <ServiceIcon card={card} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-medium text-ink">{card.label}</div>
                      <div className={cn("mt-0.5 text-[12.5px] text-ink-secondary", !(pending && !pendingUrls[card.slug]) && "truncate")} title={pending || (failed && !accounts.length) ? undefined : card.blurbFull ?? card.blurb}>
                        {pending
                          ? pendingUrls[card.slug]
                            ? "Finish setup in your browser"
                            : "Finish setup in your browser, or disconnect the pending account below to start again"
                          : failed && !accounts.length
                            ? /^failed$/i.test(serviceStatus?.status ?? "")
                              ? "Authorization failed. Try again."
                              : "Authorization expired. Try again."
                            : card.blurb}
                      </div>
                      {card.signIn === "own" && !accounts.length && !pending && (
                        <div className="mt-0.5 truncate text-[11.5px] text-ink-secondary" title="Connecting opens a page where you enter them.">
                          {NEEDS_OWN_SIGN_IN_SHORT}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      data-connector-action={card.slug}
                      disabled={desktop !== true || !configured || inventoryPhase !== "ready" || busy || included}
                      title={desktop !== true ? "Manage connections in the desktop app" : undefined}
                      onClick={() => {
                        const action = connectorPrimaryAction({ pending, pendingUrl: pendingUrls[card.slug] });
                        if (action === "label-account") {
                          // Every new account, the first one included, is
                          // labelled before OAuth starts; nothing is
                          // authorized until the label is confirmed.
                          labelFormEvent({ type: "label-account", slug: card.slug });
                          return;
                        }
                        labelFormEvent({ type: "close" });
                        setError(null);
                        if (action === "continue") {
                          void openConnectUrl(pendingUrls[card.slug]).catch((e) => setError(e.message));
                        } else {
                          void refreshStatus([card.slug]);
                          startPolling(card.slug);
                        }
                      }}
                      className={`flex min-w-[88px] items-center justify-center gap-1.5 rounded-full ${ON_CARD.button} px-3 py-2 text-[12.5px] text-ink transition-colors ${ON_CARD.buttonHover} disabled:opacity-40`}
                    >
                      {busy ? (
                        <Loader2 size={13} className="mx-auto animate-spin" />
                      ) : (
                        connectorActionLabel(inventoryPhase, {
                          busy,
                          included,
                          canContinue: Boolean(pending && pendingUrls[card.slug]),
                          pending,
                          hasAccounts: accounts.length > 0,
                          failed: Boolean(failed),
                        })
                      )}
                    </button>
                  </div>
                  {accounts.length > 0 && !CONNECTOR_SAFE_READS[card.slug] && (
                    <p className="ml-14 mt-2 text-xs text-ink-secondary">Murage checks this app when it is used.</p>
                  )}
                  {accounts.length > 0 && (
                    <div className="ml-14 mt-3 space-y-2">
                      {accounts.map((account, accountIndex) => {
                        const active = /^active$/i.test(account.status);
                        const needsReconnect = account.needsReconnect === true || !active;
                        const unverified = "checkState" in account && account.checkState === "unverified";
                        return (
                          <div key={account.id} className={`flex items-center gap-2 rounded-lg ${ON_CARD.accountRow} px-3 py-2`}>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                                {active && !needsReconnect && !unverified && <Check size={13} className="shrink-0 text-success" />}
                                <span className="truncate">{accountDisplayName(account, card.label, accountIndex)}</span>
                              </div>
                              <ConnectedAccountLine id="" status={needsReconnect ? "needs reconnecting" : unverified ? t("connectorHealth.unverified", { app: card.label }) : account.status.toLowerCase()} />
                            </div>
                            {needsReconnect && (
                              <button
                                type="button"
                                data-connector-reconnect={card.slug}
                                disabled={desktop !== true || busy}
                                onClick={() => {
                                  // Same rule as a new account: nothing is
                                  // authorized until the label form is
                                  // confirmed. The form opens with this
                                  // account's label filled in.
                                  setError(null);
                                  labelFormEvent({ type: "reconnect", slug: card.slug, accountId: account.id, alias: account.alias });
                                }}
                                className="rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-accent/25 disabled:opacity-40"
                                aria-label={`Reconnect ${accountDisplayName(account, card.label, accountIndex)} for ${card.label}`}
                              >
                                Reconnect
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={desktop !== true || busy}
                              onClick={() => {
                                if (!window.confirm(disconnectAccountConfirmation(card.label, account, accountIndex))) return;
                                disconnectAccount(card.slug, account.id);
                              }}
                              className="rounded-md px-2 py-1 text-[11px] text-ink-secondary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                              aria-label={`Disconnect ${accountDisplayName(account, card.label, accountIndex)} from ${card.label}`}
                            >
                              Disconnect
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {desktop === true && addingAccount && (
                    <ConnectLabelForm
                      key={`${card.slug}:${labelForm.opened}`}
                      compact
                      id={card.slug}
                      service={card.label}
                      initial={labelForm.initial}
                      busy={busy}
                      {...connectorLabelFormCopy({ service: card.label, hasAccounts: accounts.length > 0, reconnecting: labelForm.reconnect?.slug === card.slug })}
                      onInvalid={(message) => setError(message)}
                      onConfirm={(alias) => void connect(card.slug, connectorAuthorizeBody(labelForm, card.slug, alias))}
                      onCancel={() => cancelAlias(card.slug)}
                    />
                  )}
                </div>
              );
  };

  const content = (
      <div
        ref={dialogRef}
        role={embedded ? undefined : "dialog"}
        aria-modal={embedded ? undefined : true}
        aria-labelledby={embedded ? undefined : "plugins-title"}
        tabIndex={embedded ? undefined : -1}
        data-plugins-embedded={embedded || undefined}
        className={embedded ? "min-w-0" : cn(BOX_FRAME, "animate-pop-in h-[min(780px,calc(var(--vvh,100dvh)-2rem))] w-full max-w-[1040px] rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50")}
      >
        {!embedded && <BoxHead className="items-start gap-4 px-6 pb-3 pt-6 sm:px-8 sm:pt-7">
          <div>
            <h2 id="plugins-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">Connected apps</h2>
            <p className="mt-1 text-[13px] text-ink-secondary">{desktop === true ? t("ux.lcopyb.connected.subtitleDesktop", { apps: appsClaimFor(catalog?.total, APPS_CLAIM) }) : t("ux.lcopyb.connected.subtitleRemote")}</p>
          </div>
          <div className="flex items-center gap-1">
            {surface === "apps" && lockState === "unlocked" && (
              <button
                onClick={() => void loadConnectionInventory(true, true)}
                disabled={refreshing}
                className="rounded-lg p-2 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50"
                title="Refresh connection status"
              >
                <RefreshCw size={17} className={cn((refreshing || revalidating) && "animate-spin")} />
              </button>
            )}
            <button
              onClick={close}
              aria-label="Close connected apps"
              className="rounded-lg p-2 text-ink-secondary hover:bg-control hover:text-ink"
            >
              <X size={21} />
            </button>
          </div>
        </BoxHead>}

        {!embedded && <div className="shrink-0 border-b border-hairline/40 px-6 sm:px-8">
          <div className="flex gap-6" role="tablist" aria-label={t("ux.lcopyb.connected.tabsLabel")}>
            {(desktop === true ? ["apps", "mcp"] as const : ["apps"] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                id={`${tabsId}-surface-${item}`}
                aria-controls={`${tabsId}-surface-panel-${item}`}
                tabIndex={surface === item ? 0 : -1}
                aria-selected={surface === item}
                onKeyDown={settingsTabKeys}
                onClick={() => setSurface(item)}
                className={cn(
                  "border-b-2 px-0.5 pb-3 pt-1 text-[13.5px] font-medium transition-colors",
                  surface === item ? "border-accent text-ink" : "border-transparent text-ink-secondary hover:text-ink",
                )}
              >
                {item === "apps" ? "Connected apps" : t("ux.lcopyb.connected.toolsTab")}
              </button>
            ))}
          </div>
        </div>}

        {!embedded && desktop === true && <div hidden role="tabpanel" id={`${tabsId}-surface-panel-${surface === "apps" ? "mcp" : "apps"}`} aria-labelledby={`${tabsId}-surface-${surface === "apps" ? "mcp" : "apps"}`} />}
        <div role={embedded ? undefined : "tabpanel"} id={`${tabsId}-surface-panel-${surface}`} aria-labelledby={embedded ? undefined : `${tabsId}-surface-${surface}`} className={embedded ? undefined : "flex min-h-0 flex-1 flex-col"}>
        {surface !== "mcp" && recoveryMessage && (
          <div role="alert" className="px-6 py-2 text-[13px] text-ink-secondary">
            <p>{t("connectedApps.recoveryFailed")}</p>
            <button disabled={readOnly || admissionHeld} className="underline disabled:opacity-50" onClick={() => runNoticeAction("reconnect")}>{t("connectedApps.flux.retry")}</button>
          </div>
        )}
        {surface !== "mcp" && retryTime && <p role="status" className="px-6 py-2 text-[13px] text-ink-secondary">
          <time dateTime={new Date(admission!.retryAt!).toISOString()} title={new Date(admission!.retryAt!).toISOString()}>
            {t(admission?.status === 429 || admission?.reason === "rate_limited" ? "connectedApps.rateLimitedUntil" : "connectedApps.retryAt", { time: retryTime })}
          </time>
        </p>}
        {surface !== "mcp" && showOwnKeyRetiredLine(state.config, { anyConnected: state.config?.composio?.broker === "flux" && Object.values(status).some((entry) => entry.connected) }) && <OwnKeyRetiredLine />}
        {desktop === true && surface === "mcp" ? (
          <Suspense fallback={<div className="flex flex-1 items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary"><Loader2 size={14} className="animate-spin" /> {t("mcp.panel.loading")}</div>}>
            <McpServersPanel reconnectName={state.pluginReconnect?.slug.startsWith("mcp-") ? state.pluginReconnect.slug.slice(4) : undefined} />
          </Suspense>
        ) : lockState === "unknown" ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary">
            <Loader2 size={14} className="animate-spin" /> {t("connectedApps.lock.loading")}
          </div>
        ) : locked ? (
          readOnly ? <p className="py-4 text-[13px] text-ink-secondary">{t("ux.lcopyb.connected.subtitleRemote")}</p> : <ConnectedAppsLock onAddFluxKey={addFluxKey} retired={state.config?.composio?.migration?.state === "legacy-retired"} />
        ) : <>

        {stale && (
          // Say which of the two things is true. Silence here is what makes a
          // remembered list indistinguishable from a confirmed one.
          <div className="mx-6 mb-1 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px] text-warning sm:mx-8">
            <TriangleAlert size={14} className="mt-px shrink-0" />
            <span>
              Showing the previous account inventory.{" "}
              {inventoryFailure ?? (revalidating
                ? "Murage is still checking your connections. Refresh in a moment."
                : "Refresh connection status before adding another account.")}
              {isCredentialStoreUnreadable() && credentialStoreCauseAdvice(credentialStoreCause()) ? ` ${credentialStoreCauseAdvice(credentialStoreCause())}` : ""}
            </span>
          </div>
        )}

        <div className={embedded ? "flex min-w-0 flex-col gap-3 pb-3 pt-2" : "flex shrink-0 flex-col gap-3 px-6 pb-4 pt-5 sm:flex-row sm:items-center sm:justify-between sm:px-8"}>
          <div className={`flex w-fit max-w-full flex-wrap rounded-xl ${ON_CARD.tabs} p-1`} role="tablist" aria-label="Connected apps view">
            <button
              role="tab"
              id={`${tabsId}-marketplace`}
              aria-controls={`${tabsId}-panel-marketplace`}
              tabIndex={tab === "marketplace" ? 0 : -1}
              onKeyDown={settingsTabKeys}
              aria-selected={tab === "marketplace"}
              onClick={() => setTab("marketplace")}
              className={cn(
                "rounded-lg px-4 py-2 text-[13.5px] transition-colors",
                tab === "marketplace" ? "bg-card text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
              )}
            >
              Marketplace
            </button>
            <button
              role="tab"
              id={`${tabsId}-connected`}
              aria-controls={`${tabsId}-panel-connected`}
              tabIndex={tab === "connected" ? 0 : -1}
              onKeyDown={settingsTabKeys}
              aria-selected={tab === "connected"}
              onClick={() => setTab("connected")}
              className={cn(
                "rounded-lg px-4 py-2 text-[13.5px] transition-colors",
                tab === "connected" ? "bg-card text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
              )}
            >
              Connected{connectedCount > 0 ? ` ${connectedCount}` : ""}
            </button>
          </div>
          <label className={`flex h-11 w-full items-center gap-2.5 rounded-xl ${ON_CARD.search} px-3.5 sm:w-[320px]`}>
            <Search size={17} className="shrink-0 text-ink-secondary" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search apps"
              aria-label="Search apps"
              className="min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
          </label>
          {embedded && <button type="button" data-setting-control="connections-heading"
            disabled={refreshing || lockState !== "unlocked"} onClick={() => void loadConnectionInventory(true, true)}
            className="min-h-11 w-fit rounded-lg px-3 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50">
            {t("imageSettings.refresh")}
          </button>}
        </div>

        {/* "Temporarily unavailable" was a lie for the most common way to see
            this. The managed broker's credentials only arrive from
            electron/main.mjs when `app.isPackaged`, so EVERY dev run and every
            `node server/index.ts` lands here permanently — and the copy sent
            people hunting for an outage that did not exist. It says what is
            actually true now, and stays true for a packaged user whose broker
            really is down. */}
        {/* WHICH Composio account this is talking to, said out loud, and — for
            an install whose apps still live on Murage's own service — where
            they are in the move to FluxRouter. There are several possible
            accounts, they hold different connections, and the app used to
            switch between them in silence: connecting apps in dev on your own
            key and then running the release used to empty the list, because
            the accounts are on the far side of a different project under a
            different user id and nothing said so.

            Every branch comes from `connectedAppsNotices`, which is pure and
            takes only what the server reported, so the copy for each state is
            tested without a renderer. */}
        {notices.map((notice, index) => {
          if (notice.kind === "consent") {
            return (
              <div key={`consent-${index}`} className="mx-6 mb-1 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-[13px] text-ink sm:mx-8">
                <div>{notice.body}</div>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  {notice.actions.map((action) => (
                    <button
                      key={action.id}
                      disabled={readOnly || (claiming && action.id === "claim") || (admissionHeld && (action.id === "claim" || action.id === "reconnect"))}
                      className="font-medium underline underline-offset-2 disabled:opacity-60"
                      onClick={() => runNoticeAction(action.id)}
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          }
          return (
            <div
              key={`line-${index}`}
              className={cn(
                "mx-6 mb-1 text-[12px] sm:mx-8",
                notice.tone === "warning" ? "rounded-xl bg-warning/10 px-4 py-3 text-[13px] text-warning" : "text-ink-secondary",
              )}
            >
              {notice.text}
              {notice.action && (
                <>
                  {" "}
                  <button disabled={(readOnly && notice.action.id !== "retry") || (admissionHeld && (notice.action.id === "claim" || notice.action.id === "reconnect"))} className="font-medium underline underline-offset-2 disabled:opacity-50" onClick={() => runNoticeAction(notice.action!.id)}>
                    {notice.action.label}
                  </button>
                </>
              )}
            </div>
          );
        })}
        {/* Why this is not the whole catalog, in every mode, with Retry
            (0.1.61 L17 Part A). The managed path used to fall back to the
            featured apps without a word. */}
        {notice && (
          <div
            role="status"
            className={cn(
              "mx-6 mb-1 flex flex-wrap items-center gap-x-2 text-[12px] sm:mx-8",
              notice.tone === "warning" ? "rounded-xl bg-warning/10 px-4 py-3 text-[13px] text-warning" : "text-ink-secondary",
            )}
          >
            <span>{notice.text}</span>
            {notice.retry && (
              <button type="button" className="font-medium underline underline-offset-2" onClick={() => void loadCatalog(true)}>
                Retry
              </button>
            )}
          </div>
        )}
        {error && <div role="alert" className="mx-6 mt-2 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger sm:mx-8">{error === CACHED_CATALOG_ERROR ? t(CACHED_CATALOG_ERROR) : error}</div>}

        <div hidden role="tabpanel" id={`${tabsId}-panel-${tab === "marketplace" ? "connected" : "marketplace"}`} aria-labelledby={`${tabsId}-${tab === "marketplace" ? "connected" : "marketplace"}`} />
        <BoxBody ref={scrollRef} role="tabpanel" id={`${tabsId}-panel-${tab}`} aria-labelledby={`${tabsId}-${tab}`} className={embedded ? "max-h-[36rem] px-1 pb-4 pt-5" : "px-6 pb-7 pt-5 sm:px-8"}>
          {cards === null && tab === "marketplace" ? (
            <div className="flex items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary">
              <Loader2 size={14} className="animate-spin" /> Loading catalog…
            </div>
          ) : browsing ? (
            <div>
              <div className="mb-3 flex items-center gap-3 text-[12px] font-medium text-ink-secondary">
                <button type="button" onClick={() => { setBrowseAll(false); if (allApps.failed) setAllApps({ items: [], next: null, total: null, loading: false, done: false }); }} className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-control hover:text-ink">
                  <ArrowLeft size={13} /> Featured
                </button>
                <span>All apps{allApps.total ? ` (${allApps.total.toLocaleString("en-US")})` : ""}</span>
              </div>
              {allApps.failed && (
                <div role="status" className="mb-3 flex flex-wrap items-center gap-x-2 rounded-xl bg-warning/10 px-4 py-3 text-[13px] text-warning">
                  <span>The full list of apps is not available yet.</span>
                  <button
                    type="button"
                    className="font-medium underline underline-offset-2"
                    onClick={() => {
                      setAllApps({ items: [], next: null, total: null, loading: false, done: false });
                      void loadCatalog(true);
                    }}
                  >
                    Retry
                  </button>
                </div>
              )}
              <VirtualRows
                count={Math.ceil(Math.max(allAppsShown.length, allApps.done ? 0 : allAppsShown.length + 1) / columns)}
                scrollRef={scrollRef}
                onRange={(_first, last) => {
                  if (!allApps.done && last * columns >= allAppsShown.length - 40) loadMoreApps();
                }}
                renderRow={(line) => (
                  <div className="grid grid-cols-1 gap-x-10 md:grid-cols-2">
                    {Array.from({ length: columns }, (_unused, column) => {
                      const card = allAppsShown[line * columns + column];
                      if (card) return <div key={card.slug}>{appRow(card)}</div>;
                      return allApps.done ? null : (
                        <div key={`loading-${column}`} className="flex min-h-[88px] items-center gap-2 border-b border-hairline/35 px-1 py-4 text-[12.5px] text-ink-secondary">
                          <Loader2 size={13} className="animate-spin" /> Loading apps…
                        </div>
                      );
                    })}
                  </div>
                )}
              />
            </div>
          ) : (
            <div>
              <div className="mb-3 flex items-center justify-between gap-3 text-[12px] font-medium text-ink-secondary">
                <span>
                  {tab === "connected" ? "Your connections" : query ? (searchResults.loading ? "Searching all apps…" : `Search results${searchResults.total > visible.length ? ` (${searchResults.total.toLocaleString("en-US")})` : ""}`) : "Featured apps"}
                </span>
                {tab === "marketplace" && !query && catalog?.allApps && (
                  <button type="button" onClick={() => setBrowseAll(true)} className="rounded-md px-1.5 py-1 text-accent hover:bg-control">
                    {browseAllParts ? t(`plugins.browseAll.${browseAllParts.form}` as LocaleKey, { count: browseAllParts.count }) : t("plugins.browseAll.fallback")}
                  </button>
                )}
              </div>
              {tab === "marketplace" && query && !searchResults.loading && (searchResults.partial || searchResults.failed) && (
                <p role="status" className="mb-3 text-[12.5px] text-ink-secondary">
                  {searchResults.failed ? "Search could not reach the full list of apps." : "Searching featured apps only while the full list loads."}{" "}
                  <button type="button" className="font-medium underline underline-offset-2" onClick={() => void loadCatalog(true)}>Retry</button>
                </p>
              )}
              {tab === "connected" && connectedSummary.note && (
                <p role="status" className="mb-3 text-[12.5px] text-ink-secondary">{connectedSummary.note}</p>
              )}
              <div className="grid grid-cols-1 gap-x-10 md:grid-cols-2">
                {visible.map((card) => <div key={card.slug}>{appRow(card)}</div>)}
              </div>
            </div>
          )}
          {!browsing && (cards !== null || tab === "connected") && visible.length === 0 && !(query && searchResults.loading) && (
            <div className="flex min-h-56 flex-col items-center justify-center text-center">
              <div className="text-[14px] font-medium text-ink">
                {tab === "connected" ? connectedEmptyCopy.title : "No apps found"}
              </div>
              <div className="mt-1 text-[12.5px] text-ink-secondary">
                {tab === "connected" ? connectedEmptyCopy.description : "Try a different search."}
              </div>
              {tab === "connected" && inventoryPhase === "error" && (
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void loadConnectionInventory(true, true)}
                  className={`mt-4 flex items-center gap-1.5 rounded-lg ${ON_CARD.button} px-3 py-2 text-[12.5px] text-ink transition-colors ${ON_CARD.buttonHover} disabled:opacity-50`}
                >
                  <RefreshCw size={13} className={cn(refreshing && "animate-spin")} />
                  Retry
                </button>
              )}
            </div>
          )}
        </BoxBody>

        </>}
        </div>
      </div>
  );
  return embedded ? content : <PluginsModal dialogRef={dialogRef} lockState={lockState} close={close}>{content}</PluginsModal>;
}
