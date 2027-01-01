import "@/lib/face-g6a-words";
import { OutlookApproval } from "./OutlookApproval";
import { disconnectFailureSentence, needsOutlookApproval, OUTLOOK_APPROVAL } from "../../shared/connected-app-errors";
import { CONNECTOR_SAFE_READS } from "../../shared/connector-safe-reads";
import { cachedConnectedAppsAdmission, rememberConnectedAppsAdmission, subscribeConnectedAppsAdmission, type ConnectedAppsAdmission, cachedConnectorStatus, inventoryApps, preloadConnectedApps, pendingConnectedApps, isCredentialStoreUnreadable, credentialStoreCause, credentialStoreCauseAdvice, isRememberedUnconfirmed, rememberConnectedApps, type ConnectorInventory, type ConnectorStatus } from "@/lib/connected-apps-preload";
export { preloadConnectedApps, pendingConnectedApps, isCredentialStoreUnreadable, type ConnectorStatus, type ConnectorInventory } from "@/lib/connected-apps-preload";
// Saved app descriptions are browsable offline. Only Flux Router can start a sign-in.
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Check, ChevronRight, List, Lock, Loader2, Plug, RefreshCw, Search, X } from "lucide-react";
import gmail from "@/assets/brand/gmail.svg";
import calendar from "@/assets/brand/google-calendar.png";
import notion from "@/assets/brand/notion.svg";
import outlook from "@/assets/brand/outlook.svg";
import slack from "@/assets/brand/slack.svg";
import { api, useStore } from "@/state/store";
import { cn } from "@/lib/cn";
import { localeCode } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { BOX_FRAME, BoxBody, BoxHead } from "./ui/BoxShell";
import { SetGroup } from "./settings/SettingRows";
import { openPurchasePage, opensPurchasePages } from "@/lib/native-shell";
import { readCachedInventory, writeCachedInventory } from "@/lib/connected-apps-cache";
// The MCP servers tab is desktop-only and heavy (the paste parser rides with it),
// so it loads when the tab is opened, not with the first paint.
const McpServersPanel = lazy(() => import("./McpServersPanel").then((module) => ({ default: module.McpServersPanel })));
import {
  APPS_CLAIM,
  ConnectedAppsLock,
  connectedAppsLockState,
  hasFluxKey,
  FLUX_KEY_FIELD_SELECTOR,
  focusSettingsField,
  OwnKeyRetiredLine,
  showOwnKeyRetiredLine,
} from "./ConnectedAppsLock";
import { settingsTabKeys } from "./settings/pages/settings-tab-keys";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/apps-words-pack";
import type { LocaleKey } from "@/locales";
import { openExternalPage } from "@/lib/open-external";
import { FLUX_DASHBOARD_BILLING_PAGE } from "../../shared/flux-links";
import {
  appCategories, groupedApp, inCategory, rankCategories,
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
import { Button, IconButton } from "./ui/Button";
import { Notice } from "./ui/Notice";
import { Tabs } from "./ui/Tabs";
import { accountDisplayName, ConnectedAccountLine, ReconnectRuns, LABEL_FORM, ON_CARD } from "./ConnectedAppsSurfaces";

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
      notices.push({ kind: "line", tone: "warning", text: t("ux.face-g6a.apps.note.unreachable"), action: { id: "retry", label: t("connectedApps.flux.retry") } });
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
  return t("plugins.catalog.connect");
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

const bundledMarks = new Map([["gmail", gmail], ["googlecalendar", calendar], ["outlook", outlook], ["notion", notion], ["slack", slack]]);

function ServiceIcon({ card, local, compact }: { card: ToolkitCard; local: boolean; compact: boolean }) {
  // 0 = catalogue logo, 1 = local artwork or favicon, 2 = fallback.
  const [stage, setStage] = useState(card.logo ? 0 : card.domain ? 1 : 2);
  if (!local && stage === 0 && card.logo) {
    return <img src={card.logo} alt="" loading="lazy" className="size-9 rounded-lg object-contain" onError={() => setStage(1)} />;
  }
  const bundled = bundledMarks.get(card.slug);
  if (bundled) return <img src={bundled} alt="" className="size-9 shrink-0 rounded-lg bg-card object-contain p-1.5" />;
  if (!local && stage === 1 && card.domain) {
    return (
      <img
        src={`https://www.google.com/s2/favicons?domain=${card.domain}&sz=64`}
        alt=""
        loading="lazy"
        className="size-9 rounded-lg object-contain"
        onError={() => setStage(2)}
      />
    );
  }
  return (
    <div aria-hidden="true" className={`flex size-9 items-center justify-center rounded-lg ${ON_CARD.tile} text-[15px] font-semibold text-ink-secondary`}>
      {compact ? <Plug size={18} /> : card.label.slice(0, 1).toUpperCase()}
    </div>
  );
}

const filters = ["all", "connected", "attention", "disconnected"] as const;
const appCount = "2,600";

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
    const parked = !active || active === document.body || active === dialog || active === dialog.querySelector("[data-plugins-close]");
    if (!parked) return;
    (dialog.querySelector<HTMLElement>("[data-connected-apps-lock-primary]")
      ?? dialog.querySelector<HTMLElement>('input[placeholder]'))?.focus();
  }, [lockState, layer, dialogRef]);
  return <LayerSurface><div
    className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 min-[520px]:p-6"
    onMouseDown={(event) => event.target === event.currentTarget && close()}
  >{children}</div></LayerSurface>;
}

export function PluginsPanel({ embedded = false, readOnly = false, compact = false }: { embedded?: boolean; readOnly?: boolean; compact?: boolean } = {}) {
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
  const [opened, setOpened] = useState<string | null>(null);
  const [browseAll, setBrowseAll] = useState(false);
  const [allApps, setAllApps] = useState<{ items: ToolkitCard[]; next: string | null; total: number | null; loading: boolean; done: boolean; failed?: boolean }>({ items: [], next: null, total: null, loading: false, done: false });
  const columnQuery = embedded && !readOnly ? "(min-width: 901px)" : "(min-width: 520px)";
  const [twoColumns, setTwoColumns] = useState(() => typeof matchMedia === "function" && matchMedia(columnQuery).matches);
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
  const [storeCause, setStoreCause] = useState(() => isCredentialStoreUnreadable() ? credentialStoreCause() : undefined);
  const storeUnreadable = storeCause !== undefined || isCredentialStoreUnreadable();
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
  const lockState = connectedAppsLockState(state.config);
  const locked = lockState === "locked" && !storeUnreadable;
  const liveCatalog = useRef(lockState === "unlocked");
  liveCatalog.current = lockState === "unlocked";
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
  const [inventoryFailure, setInventoryFailure] = useState<ConnectorInventory["failure"]>();
  const [revalidating, setRevalidating] = useState(false);
  const revalidateTimer = useRef<{ tries: number; timer?: ReturnType<typeof setTimeout> }>({ tries: 0 });
  useEffect(() => () => clearTimeout(revalidateTimer.current.timer), []);
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState<string | { outlookApproval: true } | null>(null);
  const [search, setSearch] = useState(state.pluginReconnect?.slug ?? "");
  const [tab, setTab] = useState<typeof filters[number]>(readOnly && hasFluxKey(state.config) ? "connected" : "all");
  const [category, setCategory] = useState("");
  const [limit, setLimit] = useState(0);

  const pollTimers = useRef(new Map<string, ReturnType<typeof setInterval>>());
  const statusGenerations = useRef(new Map<string, number>());
  const latestStatusRequests = useRef(new Map<string, number>());

  const refreshStatus = useCallback((slugs: string[]): Promise<Record<string, ConnectorStatus>> => {
    if (!liveCatalog.current || !slugs.length) return Promise.resolve({});
    const requestGenerations = new Map(slugs.map((slug) => [slug, statusGenerations.current.get(slug) ?? 0]));
    const requestIds = new Map(slugs.map((slug) => {
      const requestId = (latestStatusRequests.current.get(slug) ?? 0) + 1;
      latestStatusRequests.current.set(slug, requestId);
      return [slug, requestId];
    }));
    return api(`/api/connectors?services=${slugs.join(",")}`)
      .then((r) => {
        if (!liveCatalog.current) return {};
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
    if (!liveCatalog.current) return Promise.resolve({});
    const requestGenerations = new Map(statusGenerations.current);
    setRefreshing(true);
    return preloadConnectedApps(force, serverForce, ownerClick)
      .then(({ services, authoritative, backendReady, apps, panel, failure, revalidating: stillRefreshing }) => {
        if (!liveCatalog.current) return {};
        setStoreCause(undefined);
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
        setInventoryPhase(isCredentialStoreUnreadable() ? "error" : inventoryPhaseAfterAnswer({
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

  const canAuthorize = hasFluxKey(state.config) && desktop === true && configured && panelFields.broker === "flux" && panelFields.fluxConfigured;

  const notices = connectedAppsNotices({ configured, stale, mode, fields: panelFields, consentDismissed, fieldsKnown: panelFieldsKnown, keysReadable: !storeUnreadable });

  /** The lock's one button: Settings → Models, cursor in the Flux key field. */
  const addFluxKey = useCallback(() => {
    dispatch({ type: "togglePlugins", open: false });
    dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "flux-router-key" });
    focusSettingsField(FLUX_KEY_FIELD_SELECTOR);
  }, [dispatch]);

  /** What each notice's button does. Moving connected apps is the only one
   * that changes anything, and it runs in the main process (it holds the
   * credentials); the rest just open the right settings section. */
  const loadCatalogRef = useRef<((retry?: boolean) => Promise<void>) | null>(null);
  const runNoticeAction = useCallback((action: ConnectedAppsNoticeAction) => {
    if (readOnly && action !== "retry") return;
    if (lockState !== "unlocked" && (action === "reconnect" || action === "claim" || action === "retry")) return;
    if (admissionHeld && (action === "reconnect" || action === "claim")) return;
    if (action === "reconnect") {
      const reconnect = (recoveryMessage ? undefined : window.muragebox?.reconnectConnectedApps)
        ?? (() => api("/api/connectors/recovery/retry", { method: "POST" }));
      setError(null);
      void reconnect()
        .then((result) => {
          if (result.outcome === "held" || result.outcome === "deferred" || !result.reconnected) {
            if (result.outcome) rememberConnectedAppsAdmission({ ...result, outcome: result.outcome, reason: result.reason ?? "upstream_unavailable" });
            if (result.outcome !== "completed" || (!recoveryMessage && result.reason !== "cleanup_completed")) {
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
  }, [dispatch, loadConnectionInventory, readOnly, admissionHeld, recoveryMessage, lockState]);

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
    if (!liveCatalog.current) return Promise.resolve();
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
        if (Array.isArray(r.items)) setAllApps({ items: r.items, total: answer.total, next: null, loading: false, done: true });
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

  // An unreadable credential store cannot tell us whether the owner has a key.
  useEffect(() => {
    if (lockState === "unlocked") return;
    let alive = true;
    void pendingConnectedApps()?.then(() => {
      if (alive && isCredentialStoreUnreadable()) setStoreCause((current) => current ?? credentialStoreCause());
    });
    return () => {
      alive = false;
    };
  }, [lockState]);

  useEffect(() => {
    if (lockState === "unknown") return;
    let alive = true;
    catalogAnswered.current = false;
    if (lockState === "unlocked") {
      void loadConnectionInventory();
      void loadCatalog();
    } else {
      if (Object.keys(statusRef.current).length) setStale(true);
      setError(null);
      setInventoryFailure(undefined);
      setRevalidating(false);
      setPanelFieldsKnown(false);
      setPanelFields(EMPTY_CONNECTOR_PANEL_FIELDS);
    }
    const firstRequest = catalogRequest.current;
    api("/api/connectors/catalog/cached")
      .then((r) => {
        if (!alive || catalogRequest.current !== firstRequest || catalogAnswered.current) return;
        if (!r?.held && lockState === "unlocked") return;
        const answer = catalogAnswerFrom(r);
        if (lockState === "locked") {
          setStoreCause(typeof r?.credentialStoreCause === "string" ? r.credentialStoreCause : undefined);
          setAllApps({ items: Array.isArray(r?.items) ? r.items : [], total: answer.total, next: null, loading: false, done: true });
        }
        setCards(r?.cards ?? []);
        setCatalog(answer);
        if (lockState === "unlocked" && Array.isArray(r?.items)) setAllApps({ items: r.items, total: answer.total, next: null, loading: false, done: true });
      })
      .catch(() => {
        if (!alive || catalogAnswered.current) return;
        if (lockState === "locked") {
          setCards([]);
          setCatalog(catalogAnswerFrom(null));
        } else setError((current) => current || CACHED_CATALOG_ERROR);
      });
    return () => {
      alive = false;
      catalogRequest.current++;
      clearTimeout(catalogRetry.current.timer);
    };
  }, [lockState, loadConnectionInventory, loadCatalog]);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia(columnQuery);
    const change = () => setTwoColumns(query.matches);
    query.addEventListener?.("change", change);
    return () => query.removeEventListener?.("change", change);
  }, [columnQuery]);

  // Typing searches the whole catalog (the service, or the copy on this
  // computer when the service does not search), after a short pause.
  const query = search.trim();
  const searchAgain = catalog; // A successful retry can return the same source and total.

  useEffect(() => {
    if (lockState !== "unlocked" || tab === "connected" || tab === "attention" || !query) {
      setSearchResults((current) => current.query || current.loading ? { query: "", items: [], total: 0, loading: false } : current);
      return;
    }
    let alive = true;
    setSearchResults((current) => ({ ...current, query, loading: true }));
    const timer = setTimeout(() => {
      api(`/api/connectors/catalog/search?q=${encodeURIComponent(query)}`)
        .then((r) => {
          if (!alive || !liveCatalog.current) return;
          const items: ToolkitCard[] = Array.isArray(r?.items) ? r.items : [];
          // A search over the featured apps only (the full list is still
          // loading, or the service could not answer) says so.
          setSearchResults({ query, items, total: typeof r?.total === "number" ? r.total : items.length, loading: false, partial: r?.source === "curated" || typeof r?.reason === "string" });
          const updates = Object.fromEntries(items.map(item => [item.slug, item]));
          setKnownApps(current => ({ ...current, ...updates }));
          // Clearing the search must not restore Connect from an older saved card.
          if (r?.source === "service" && items.length) {
            const refresh = (card: ToolkitCard) => Object.hasOwn(updates, card.slug) ? { ...card, ...updates[card.slug] } : card;
            setCards(current => current?.map(refresh) ?? null);
            setAllApps(current => ({ ...current, items: current.items.map(refresh) }));
          }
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
    if (lockState !== "unlocked" || allAppsLoading.current || current.done) return;
    allAppsLoading.current = true;
    setAllApps((latest) => ({ ...latest, loading: true }));
    const cursor = current.next;
    api(`/api/connectors/catalog/page?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
      .then((r) => {
        if (!liveCatalog.current) return;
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
        if (!liveCatalog.current) return;
        // Stop asking on every scroll; "Featured" then "Browse all" asks again.
        setAllApps((latest) => ({ ...latest, loading: false, done: true, failed: true }));
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        allAppsLoading.current = false;
      });
  }, [lockState]);

  // A finished walk or a Retry starts All apps again from the top.
  useEffect(() => {
    setAllApps((current) => current.failed ? { items: [], next: null, total: null, loading: false, done: false } : current);
  }, [searchAgain]);

  useEffect(() => {
    if (lockState === "unlocked" && browseAll && !allApps.items.length && !allApps.done) loadMoreApps();
  }, [lockState, browseAll, allApps.items.length, allApps.done, loadMoreApps]);

  const openConnectUrl = async (url: string) => {
    // If a popup blocker rejects the first asynchronous open, the visible
    // Continue button retries from a direct user gesture using the URL
    // retained in pendingUrls.
    await openExternalPage(url, "Your browser blocked the connection page. Click Continue to open it.");
  };

  const [showRuns, setShowRuns] = useState(false);
  const startPolling = (slug: string, reconnect = false) => {
    const old = pollTimers.current.get(slug);
    if (old) clearInterval(old);
    let tries = 0;
    const timer = setInterval(() => {
      void refreshStatus([slug]).then((services) => {
        const state = services[slug];
        const ended = (state?.connected && !state.pending) || (state?.status && /^(expired|failed)$/i.test(state.status));
        if (reconnect && state?.connected && !state.pending && !state.needsReconnect && !/^(expired|failed)$/i.test(state.status ?? "")) setShowRuns(true);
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
    if (!canAuthorize || inventoryPhase !== "ready") return;
    statusGenerations.current.set(slug, (statusGenerations.current.get(slug) ?? 0) + 1);
    setBusySlug(slug);
    setError(null);
    try {
      const { url } = await api(`/api/connectors/${slug}/authorize`, { method: "POST", body: JSON.stringify(body) });
      if (!liveCatalog.current) return;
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
      startPolling(slug, Boolean(body.reconnect));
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
        setError(slug === "outlook" && message === OUTLOOK_APPROVAL ? { outlookApproval: true } : message);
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
    if (desktop !== true || !liveCatalog.current) return;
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

  const { inventory, needs, featured, full, categories, heldSlugs, confirmedAccounts } = useMemo(() => {
    const inventory = connectedCards(status, [cards, allApps.items, knownApps]).map(groupedApp);
    const held = new Set(inventory.map(card => card.slug));
    const confirmedAccounts = new Map<string, number>();
    const needs = new Set(inventory.filter(({ slug }) => {
      const service = status[slug];
      const accounts = service.accounts ?? [];
      const accountNeedsReconnect = accounts.some(account => account.needsReconnect || !/^active$/i.test(account.status));
      if (compact && inventoryPhase === "ready" && !stale && service.connected && !service.pending && (!service.needsReconnect || accountNeedsReconnect)) {
        const confirmed = accounts.filter(account => /^active$/i.test(account.status) && !account.needsReconnect
          && !("checkState" in account && account.checkState === "unverified")).length;
        if (confirmed) confirmedAccounts.set(slug, confirmed);
      }
      return !service.connected || service.pending || service.needsReconnect ||
        (compact && accounts.length > 0 && !confirmedAccounts.has(slug)) ||
        accountNeedsReconnect;
    }).map(card => card.slug));
    const merge = (list: ToolkitCard[]) => collapseDuplicateCards([
      ...inventory, ...list.filter(card => !held.has(card.slug)).map(groupedApp),
    ], held);
    const featured = merge(cards ?? []);
    const full = catalog?.allApps && allApps.items.length ? merge(allApps.items) : featured;
    const ranked = rankCategories(full, appCategories.length);
    const categories = appCategories.filter(key => ranked.inline.includes(key));
    return { inventory, needs, featured, full, categories, heldSlugs: held, confirmedAccounts };
  }, [cards, allApps.items, knownApps, status, catalog?.allApps, compact, inventoryPhase, stale]);
  const browsing = tab === "all" && browseAll && !query && !category && catalog?.allApps === true;
  const remoteMatches = lockState === "unlocked" && query && query === searchResults.query && !searchResults.loading
    ? searchResults.items : [];
  const matches = query ? full.filter(card => matchesSearch(card, query) ||
    status[card.slug]?.accounts?.some(account => account.alias?.toLowerCase().includes(query.toLowerCase()))) : [];
  const bySlug = new Map(matches.map(card => [card.slug, card]));
  for (const card of remoteMatches) if (!bySlug.has(card.slug)) bySlug.set(card.slug, groupedApp(card));
  const candidates = query ? collapseDuplicateCards([...bySlug.values()], heldSlugs, inventory)
    : category || tab !== "all" ? full : featured;
  const connectedSlugs = compact ? confirmedAccounts : heldSlugs;
  const visible = candidates.filter(card => (!category || inCategory(card, category)) &&
    (tab === "all" || (tab === "attention" ? needs.has(card.slug) : tab === "connected" ? connectedSlugs.has(card.slug) : !heldSlugs.has(card.slug))));
  const allAppsShown = browsing && allApps.items.length ? [...full].sort((a, b) => a.label.localeCompare(b.label)) : [];
  const clear = () => {
    setTab("all");
    setSearch("");
    setCategory("");
    setBrowseAll(false);
    dialogRef.current?.querySelector<HTMLInputElement>("input[placeholder]")?.focus();
  };
  useEffect(() => {
    setLimit(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [tab, query, category, browseAll]);
  const columns = twoColumns ? 2 : 1;
  const connectedSummary = compact ? null : connectedTabSummary(status);
  const connectedCount = connectedSummary?.ready ?? confirmedAccounts.size;
  const catalogueSize = compact ? appCountParts(catalog?.total) : null;
  const catalogueCount = catalogueSize && (catalogueSize.form === "other"
    ? sw("settings.apps.catalogTotal", { count: catalogueSize.count })
    : t(`plugins.appCount.${catalogueSize.form}`, { count: catalogueSize.count }));
  const searchLabel = compact ? sw("settings.apps.search") : t("plugins.catalog.search", { count: appCount });
  const showGroups = tab === "all" && !query && !category && !browsing;
  const grouped = embedded && !readOnly && showGroups;
  const firstGroup = grouped ? inventory.length + 4 : Math.max(4, inventory.length);
  const shown = limit || (showGroups ? firstGroup : 24);
  const displayed = visible.slice(0, shown);
  const connectedCardsShown = grouped ? displayed.filter(card => connectedSlugs.has(card.slug)) : [];
  const attentionCardsShown = grouped && compact ? displayed.filter(card => !connectedSlugs.has(card.slug) && needs.has(card.slug)) : [];
  const featuredCardsShown = grouped ? displayed.filter(card => !connectedSlugs.has(card.slug) && !(compact && needs.has(card.slug))) : displayed;
  const unreachable = notices.some(item => item.kind === "line" && item.action?.id === "retry");
  const notice = lockState === "locked" ? null : catalogNotice({ source: catalog?.source, reason: catalog?.reason, detail: catalog?.detail, unreachable });
  const retry = () => {
    if (browsing && allApps.failed) setAllApps({ items: [], next: null, total: null, loading: false, done: false });
    if (unreachable) runNoticeAction("retry");
    else void loadCatalog(true);
  };
  const connectedEmptyCopy = connectedInventoryCopy(inventoryPhase);
  const close = () => dispatch({ type: "togglePlugins", open: false });

  const grid = `grid gap-2.5 pb-2.5 ${twoColumns ? "grid-cols-2" : "grid-cols-1"}`;
  const appRow = (card: ToolkitCard) => {
    const serviceStatus = status[card.slug];
    const pending = serviceStatus?.pending;
    const failed = serviceStatus?.status && /^(expired|failed)$/i.test(serviceStatus.status);
    const accounts = serviceStatus?.accounts ?? [];
    const approval = !pending && !error && (
      (/^failed$/i.test(serviceStatus?.status ?? "") && needsOutlookApproval(card.slug, serviceStatus?.statusReason)) ||
      accounts.some(account => /^failed$/i.test(account.status) && needsOutlookApproval(card.slug, account.statusReason))
    );
    const reconnect = !pending && accounts.find(account => account.needsReconnect || !/^active$/i.test(account.status) || (serviceStatus?.needsReconnect && accounts.length === 1));
    // connected with no accounts and nothing in flight = a no-auth
    // toolkit: there is no OAuth to run, so "Connect" would mint a
    // pointless authorize. It ships included.
    const included = card.noAuth === true
      || (serviceStatus?.connected === true && !accounts.length && !pending && !failed);
    const unavailable = card.active === false || card.toolCount === 0 || (card.signIn === "none" && !included);
    const offer = locked && !unavailable && !included && desktop === true;
    const allowed = canAuthorize && inventoryPhase === "ready" && !unavailable && !included;
    const addingAccount = allowed && labelForm.slug === card.slug && !pending;
    const busy = busySlug === card.slug;
    const manage = compact && accounts.length > 0 && !pending;
    const expandable = manage || (accounts.length > 0 && !embedded && tab !== "connected" && tab !== "attention" && !pending);
    const expanded = !expandable || opened === card.slug || addingAccount;
    const connected = accounts.length > 0 && !pending && !failed && !serviceStatus?.needsReconnect && !reconnect;
    const unchecked = stale || inventoryPhase !== "ready" || accounts.some(account => "checkState" in account && account.checkState === "unverified");
    const reconnectButton = (account: typeof accounts[number], accountIndex: number) => (
      <button
        type="button"
        data-connector-reconnect={card.slug}
        disabled={!allowed || busy}
        onClick={() => {
          setError(null);
          labelFormEvent({ type: "reconnect", slug: card.slug, accountId: account.id, alias: account.alias });
        }}
        className="rounded-md bg-accent/15 px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-accent/25 disabled:opacity-40"
        aria-label={`Reconnect ${accountDisplayName(account, card.label, accountIndex)} for ${card.label}`}
      >
        Reconnect
      </button>
    );
    return (
      <div
        key={card.slug}
        className="lk-card min-h-[66px] min-w-0 px-3 py-3.5"
      >
        <div className="flex flex-wrap items-center gap-3">
          <ServiceIcon key={`${card.logo ?? ""}|${card.domain ?? ""}`} card={card} local={lockState !== "unlocked"} compact={compact} />
          <div className="min-w-[min(100px,100%)] flex-1">
            <div data-connector-slug={card.slug} className="truncate text-[14px] font-medium text-ink">
              {expandable && !manage ? <button type="button" aria-expanded={expanded}
                className="inline-flex max-w-full items-center gap-1 rounded text-left focus-visible:ring-2 focus-visible:ring-focus"
                onClick={() => setOpened(opened === card.slug ? null : card.slug)}>
                <span className="truncate">{card.label}</span>
                <ChevronRight size={13} aria-hidden="true" className={cn("shrink-0", expanded && "rotate-90")} />
              </button> : card.label}
            </div>
            <div className={cn("mt-0.5 text-[12.5px] text-ink-secondary", !(pending && !pendingUrls[card.slug]) && "truncate")} title={pending || (failed && !accounts.length) ? undefined : card.blurbFull ?? card.blurb}>
              {pending
                ? pendingUrls[card.slug]
                  ? "Finish setup in your browser"
                  : "Finish setup in your browser, or disconnect the pending account below to start again"
                : manage && reconnect ? t("connectorHealth.reconnect") : manage && connected && !unchecked ? t("ux.face-g6a.apps.state.connected") : approval ? card.blurb : failed && !accounts.length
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
          {manage && <Button aria-expanded={expanded} aria-label={`${sw("settings.apps.manage")} ${card.label}`} disabled={addingAccount}
            onClick={() => setOpened(opened === card.slug ? null : card.slug)}>
            {sw("settings.apps.manage")}
          </Button>}
          {!expanded && reconnect && !unavailable && !included ? reconnectButton(reconnect, accounts.indexOf(reconnect))
            : manage && !expanded ? null
            : !expanded && connected && !unavailable ? <span className="text-[12px] text-ink-secondary">
              {t(unchecked ? "ux.face-g6a.apps.unchecked" : "ux.face-g6a.apps.state.connected")}
            </span> : <button
            type="button"
            data-connector-action={card.slug}
            aria-label={offer ? t("plugins.catalog.locked", { app: card.label }) : undefined}
            disabled={busy || (!offer && !allowed)}
            title={desktop !== true ? "Manage connections in the desktop app" : undefined}
            onClick={() => {
              if (offer) {
                dialogRef.current?.querySelector<HTMLButtonElement>("[data-connected-apps-lock-primary]")?.focus();
                return;
              }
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
            className={`flex max-w-[48%] shrink-0 items-center justify-center gap-1.5 rounded-lg ${ON_CARD.button} px-2.5 py-1.5 text-[13px] font-medium text-ink transition-colors ${ON_CARD.buttonHover} disabled:cursor-default disabled:bg-transparent disabled:text-ink-secondary`}
          >
            {unavailable ? t("plugins.catalog.unavailable") : included ? t("plugins.catalog.included")
              : offer ? <><Lock size={13} aria-hidden="true" />{t("plugins.catalog.connect")}</>
              : !canAuthorize && (panelFieldsKnown || locked) ? t("plugins.catalog.unavailable") : busy ? (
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
          </button>}
        </div>
        {approval ? <OutlookApproval /> : card.slug === "outlook" && !serviceStatus?.connected && lockState === "unlocked" && <p className="lk-meta">{t("botEmail.outlookAdmin")}</p>}
        {expanded && accounts.length > 0 && !CONNECTOR_SAFE_READS[card.slug] && (
          <p className="ml-14 mt-2 text-xs text-ink-secondary">Murage checks this app when it is used.</p>
        )}
        {expanded && accounts.length > 0 && (
          <div className="mt-3 space-y-2">
            {accounts.map((account, accountIndex) => {
              const active = /^active$/i.test(account.status);
              const needsReconnect = account.needsReconnect === true || !active || account === reconnect;
              const unverified = "checkState" in account && account.checkState === "unverified";
              return (
                <div key={account.id} className={`flex flex-wrap items-center gap-2 rounded-lg ${ON_CARD.accountRow} px-3 py-2`}>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                      {active && !needsReconnect && inventoryPhase === "ready" && !stale && !unverified && <Check size={13} className="shrink-0 text-success" />}
                      <span className="truncate">{accountDisplayName(account, card.label, accountIndex)}</span>
                    </div>
                    <ConnectedAccountLine id="" status={needsReconnect ? "needs reconnecting" : stale || inventoryPhase !== "ready" ? t("ux.face-g6a.apps.unchecked") : unverified ? t("connectorHealth.unverified", { app: card.label }) : account.status.toLowerCase()} />
                  </div>
                  {needsReconnect && !included && !unavailable && reconnectButton(account, accountIndex)}
                  <button
                    type="button"
                    disabled={desktop !== true || lockState !== "unlocked" || busy}
                    onClick={() => {
                      if (!window.confirm(disconnectAccountConfirmation(card.label, account, accountIndex))) return;
                      disconnectAccount(card.slug, account.id);
                    }}
                    className="lk-btn text-[11px] hover:text-danger disabled:opacity-40"
                    data-kind="secondary"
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
          <div className={LABEL_FORM}><ConnectLabelForm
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
          /></div>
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
        className={embedded ? "min-w-0" : cn(BOX_FRAME, "lk-dialog max-h-full w-full max-w-[720px] max-[520px]:h-full")}
      >
        {!embedded && <BoxHead className="lk-dialog-head">
          <h2 id="plugins-title" className="lk-dialog-title">{t("settings.l1.card.connections.apps")}</h2>
          <div className="flex items-center gap-1">
            {surface === "apps" && lockState === "unlocked" && (
              <IconButton name={t("plugins.catalog.check")} icon={RefreshCw} disabled={refreshing}
                className={(refreshing || revalidating) ? "[&>svg]:animate-spin" : undefined} onClick={() => void loadConnectionInventory(true, true)} />
            )}
            <IconButton data-plugins-close icon={X} name={t("ux.face-g6a.apps.close")} onClick={close} />
          </div>
        </BoxHead>}
        <div className={embedded ? undefined : "flex min-h-0 flex-1 flex-col"}>
        {!embedded && <>
          <p className="text-ink-secondary">{desktop === true ? t("ux.lcopyb.connected.subtitleDesktop", { apps: appsClaimFor(catalog?.total, APPS_CLAIM) }) : t("ux.lcopyb.connected.subtitleRemote")}</p>
          <Tabs label={t("ux.lcopyb.connected.tabsLabel")} value={surface} onPick={setSurface}
            options={(desktop === true ? ["apps", "mcp"] as const : ["apps"] as const).map(item => ({
              value: item, label: item === "apps" ? t("settings.l1.card.connections.apps") : t("ux.lcopyb.connected.toolsTab"),
              id: `${tabsId}-surface-${item}`, panelId: `${tabsId}-surface-panel-${item}`,
            }))} />
        </>}
        {!embedded && desktop === true && <div hidden role="tabpanel" id={`${tabsId}-surface-panel-${surface === "apps" ? "mcp" : "apps"}`} aria-labelledby={`${tabsId}-surface-${surface === "apps" ? "mcp" : "apps"}`} />}
        <div role={embedded ? undefined : "tabpanel"} id={`${tabsId}-surface-panel-${surface}`} aria-labelledby={embedded ? undefined : `${tabsId}-surface-${surface}`} className={embedded ? undefined : "flex min-h-0 flex-1 flex-col overflow-y-auto"}>
        {showRuns && state.routineRuns?.some(run => run.status === "failed") && <ReconnectRuns onClose={close} />}
        {surface !== "mcp" && lockState === "unlocked" && recoveryMessage && (
          <div role="alert" className="lk-meta">
            <Notice tone="warn" title={t("connectedApps.recoveryFailed")} action={
              <Button disabled={readOnly || admissionHeld} onClick={() => runNoticeAction("reconnect")}>{t("connectedApps.flux.retry")}</Button>} />
          </div>
        )}
        {surface !== "mcp" && retryTime && <p role="status" className="lk-meta">
          <time dateTime={new Date(admission!.retryAt!).toISOString()} title={new Date(admission!.retryAt!).toISOString()}>
            {t(admission?.status === 429 || admission?.reason === "rate_limited" ? "connectedApps.rateLimitedUntil" : "connectedApps.retryAt", { time: retryTime })}
          </time>
        </p>}
        {surface !== "mcp" && showOwnKeyRetiredLine(state.config, { anyConnected: state.config?.composio?.broker === "flux" && Object.values(status).some((entry) => entry.connected) }) && <OwnKeyRetiredLine />}
        {desktop === true && surface === "mcp" ? (
          <Suspense fallback={<div className="flex flex-1 items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary"><Loader2 size={14} className="animate-spin" /> {t("mcp.panel.loading")}</div>}>
            <McpServersPanel onReconnected={() => setShowRuns(true)} reconnectName={state.pluginReconnect?.slug.startsWith("mcp-") ? state.pluginReconnect.slug.slice(4) : undefined} />
          </Suspense>
        ) : lockState === "unknown" ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary">
            <Loader2 size={14} className="animate-spin" /> {t("connectedApps.lock.loading")}
          </div>
        ) : <>
        <div className={embedded ? "" : "shrink-0 px-6 pt-4 sm:px-8"}>
          {compact ? (catalogueCount || confirmedAccounts.size > 0) && <div className="mb-3.5 flex flex-wrap items-baseline gap-x-3">
            {catalogueCount && <h3 className="text-[26px] font-bold leading-9 tracking-tight text-ink">{catalogueCount}</h3>}
            {confirmedAccounts.size > 0 && <span className="text-[13px] text-ink-secondary">{sw(confirmedAccounts.size === 1 ? "settings.apps.accountTotal.one" : "settings.apps.accountTotal", {
              accounts: [...confirmedAccounts.values()].reduce((sum, count) => sum + count, 0).toLocaleString(localeCode()), apps: confirmedAccounts.size.toLocaleString(localeCode()),
            })}</span>}
          </div> : <div className="mb-3.5 flex flex-wrap items-baseline gap-x-3">
            <h3 className="text-[26px] font-bold leading-9 tracking-tight text-ink lg:text-[30px]">{t("plugins.appCount.plus", { count: appCount })}</h3>
            {locked && <span className="text-[15px] text-ink-secondary">{t("plugins.catalog.intro")}</span>}
          </div>}
          {locked && !readOnly && <ConnectedAppsLock onAddFluxKey={addFluxKey} retired={state.config?.composio?.migration?.state === "legacy-retired"} compact={compact} />}
        </div>

        {(stale || storeUnreadable) && <p className="lk-meta">
          Showing the previous account inventory.{" "}
          {inventoryFailure?.message ?? (revalidating ? "Murage is still checking your connections. Refresh in a moment."
            : lockState === "unlocked" && "Refresh connection status before adding another account.")}
          {lockState === "unlocked" && inventoryFailure?.status === 401 && panelFields.broker === "flux" && !panelFields.migration.tokenError && (
            <button disabled={readOnly || admissionHeld} className="ml-1 underline disabled:opacity-50" onClick={() => runNoticeAction("reconnect")}>{t("connectedApps.flux.reconnect")}</button>
          )}
          {storeUnreadable && ` ${credentialStoreCauseAdvice(storeCause ?? credentialStoreCause())}`}
          {locked && stale && ` ${t("connectedApps.flux.tokenReconnect")}`}
        </p>}

        <div className={cn("flex shrink-0 flex-col gap-2.5 pb-3", !embedded && "px-6 sm:px-8")}>
          <label className={`flex h-12 items-center gap-2 rounded-xl border border-ink-secondary ${compact ? "bg-card" : ON_CARD.search} px-3 focus-within:ring-2 focus-within:ring-focus`}>
            <Search size={18} className="shrink-0 text-ink-secondary" />
            <input data-setting-control={embedded ? "connections-heading" : undefined} value={search} onChange={(event) => setSearch(event.target.value)}
              placeholder={searchLabel}
              aria-label={searchLabel}
              className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-secondary focus:outline-none" />
          </label>
          <div className="flex flex-wrap items-center gap-3 text-[13px] text-ink-secondary">
            <div className={`flex max-w-full flex-wrap rounded-lg ${ON_CARD.tabs} p-0.5`} role="tablist" aria-label="Connected apps view">
              {filters.map(filter => {
                const count = filter === "connected" ? connectedCount : filter === "attention" ? needs.size : 0;
                return (
                <button key={filter} role="tab" id={`${tabsId}-${filter}`} aria-controls={`${tabsId}-panel-${filter}`}
                  tabIndex={tab === filter ? 0 : -1} onKeyDown={settingsTabKeys} aria-selected={tab === filter}
                  onClick={() => { setTab(filter); setBrowseAll(false); }}
                  className={cn("rounded-md px-2.5 py-1 font-medium hover:text-ink", tab === filter && "bg-card text-ink ring-1 ring-ink-secondary")}>
                  {t(`plugins.catalog.${filter}`)}
                  {(count > 0 || !embedded && (filter === "connected" || filter === "attention")) && <>{" "}
                    <span className="ml-1.5 rounded-full bg-control px-1.5 text-xs text-ink">{count}</span></>}
                </button>
                );
              })}
            </div>
            <label className="flex max-w-full flex-wrap items-center gap-2">{t("plugins.catalog.category")}
              <select value={category} onChange={event => { setCategory(event.target.value); setBrowseAll(false); }}
                aria-label={t("plugins.catalog.category")} className="min-h-8 max-w-full rounded-lg border border-ink-secondary bg-card px-2 text-ink">
                <option value="">{t("plugins.catalog.categories")}</option>
                {categories.map(key => <option key={key} value={key}>{t(`plugins.catalog.${key}`)}</option>)}
              </select>
            </label>
            {(query || tab !== "all" || category || browseAll) && <Button onClick={clear}>{t("plugins.catalog.clear")}</Button>}
            {embedded && lockState === "unlocked" && <Button icon={RefreshCw}
              disabled={refreshing} onClick={() => void loadConnectionInventory(true, true)}>
              {stale ? t("imageSettings.refresh") : t("plugins.catalog.check")}
            </Button>}
          </div>
        </div>
        {catalog?.source === "cache" && !notice && <p role="status" className="text-[13px] text-ink-secondary">{t("plugins.catalog.stale")}</p>}
        {catalog?.source === "curated" && lockState === "locked" && <p role="status" className="text-[13px] text-ink-secondary">
          {t(cards?.length ? "plugins.catalog.missing" : "plugins.catalog.unreadable")}
        </p>}

        {lockState === "unlocked" && notices.map((item, index) => {
          if (item.kind === "consent") return <Notice key={index} tone="warn" title={item.body}>
            <div className="mt-2 flex flex-wrap gap-2">
              {item.actions.map(action => <Button key={action.id} kind={action.id === "claim" ? "primary" : "secondary"}
                disabled={readOnly || (claiming && action.id === "claim") || (admissionHeld && (action.id === "claim" || action.id === "reconnect"))}
                onClick={() => runNoticeAction(action.id)}>{action.label}</Button>)}
            </div>
          </Notice>;
          const action = item.action;
          if (action?.id === "retry" && notice?.retry) return null;
          return <Notice key={index} title={item.text} tone={item.tone === "warning" ? "warn" : undefined}
            action={action && <Button disabled={(readOnly && action.id !== "retry") || (admissionHeld && (action.id === "claim" || action.id === "reconnect"))}
              onClick={() => runNoticeAction(action.id)}>{action.label}</Button>} />;
        })}
        {error && typeof error !== "string" ? <OutlookApproval /> : error && <div role="alert"><Notice tone="bad" title={error === CACHED_CATALOG_ERROR ? t(CACHED_CATALOG_ERROR) : error} /></div>}
        {notice && <Notice tone={notice.tone === "warning" ? "warn" : undefined} title={notice.title} text={notice.text}
          action={notice.retry && <Button onClick={retry}>{t("connectedApps.flux.retry")}</Button>} />}
        {filters.filter(key => key !== tab).map(key => <div key={key} hidden role="tabpanel" id={`${tabsId}-panel-${key}`} aria-labelledby={`${tabsId}-${key}`} />)}
        <BoxBody ref={scrollRef} tabIndex={-1} role="tabpanel" id={`${tabsId}-panel-${tab}`} aria-labelledby={`${tabsId}-${tab}`} className={embedded ? cn("px-0.5 pb-4 pt-3", browsing && "max-h-[36rem]") : "min-h-48 px-6 pb-7 pt-3 sm:px-8"}>
          {cards === null && tab === "all" ? (
            <div className="flex items-center justify-center gap-2 py-24 text-[13px] text-ink-secondary">
              <Loader2 size={14} className="animate-spin" /> Loading catalog…
            </div>
          ) : browsing ? (
            <div>
              <div className="mb-3 flex items-center gap-3 text-[12px] font-medium text-ink-secondary">
                <button type="button" onClick={() => { setBrowseAll(false); if (allApps.failed) setAllApps({ items: [], next: null, total: null, loading: false, done: false }); }} className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-control hover:text-ink">
                  <ArrowLeft size={13} /> Featured
                </button>
                <span>{t("plugins.catalog.az")}</span>
              </div>
              {allApps.failed && !notice?.retry && <Notice tone="warn" title="The full list of apps is not available yet."
                action={<Button onClick={retry}>{t("connectedApps.flux.retry")}</Button>} />}
              <VirtualRows estimate={76}
                count={Math.ceil(Math.max(allAppsShown.length, allApps.done ? 0 : allAppsShown.length + 1) / columns)}
                scrollRef={scrollRef}
                onRange={(_first, last) => {
                  if (!allApps.done && last * columns >= allAppsShown.length - 40) loadMoreApps();
                }}
                renderRow={(line) => (
                  <div className={grid}>
                    {Array.from({ length: columns }, (_unused, column) => {
                      const card = allAppsShown[line * columns + column];
                      if (card) return appRow(card);
                      return allApps.done ? null : (
                        <div key={`loading-${column}`} className="flex min-h-14 items-center gap-2 border-b border-hairline/35 px-1 py-4 text-[12.5px] text-ink-secondary">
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
              {!grouped && <div className="mb-2 text-[13px] font-semibold text-ink">
                {query ? t("plugins.catalog.results", { query }) : category ? t(`plugins.catalog.${category}` as LocaleKey)
                  : tab === "all" ? t("plugins.catalog.featured") : t(`plugins.catalog.${tab}`)}
              </div>}
              {(tab === "all" || tab === "disconnected") && query && !notice?.retry && !searchResults.loading && (searchResults.partial || searchResults.failed) && (
                <p role="status" className="mb-3 text-[12.5px] text-ink-secondary">
                  {searchResults.failed ? "Search could not reach the full list of apps." : "Searching featured apps only while the full list loads."}{" "}
                  <Button onClick={retry}>{t("connectedApps.flux.retry")}</Button>
                </p>
              )}
              {tab === "connected" && connectedSummary?.note && (
                <p role="status" className="mb-3 text-[12.5px] text-ink-secondary">{connectedSummary.note}</p>
              )}
              {connectedCardsShown.length > 0 && <SetGroup title={t("plugins.catalog.connected")} plain>
                <div className={grid}>{connectedCardsShown.map(appRow)}</div>
              </SetGroup>}
              {attentionCardsShown.length > 0 && <SetGroup title={t("plugins.catalog.attention")} plain>
                <div className={grid}>{attentionCardsShown.map(appRow)}</div>
              </SetGroup>}
              {grouped ? featuredCardsShown.length > 0 && <SetGroup title={t("plugins.catalog.featured")} plain>
                <div className={grid}>{featuredCardsShown.map(appRow)}</div>
              </SetGroup> : <div className={grid}>{featuredCardsShown.map(appRow)}</div>}
              {visible.length > shown && (
                <Button onClick={() => setLimit(shown + 24)}>{t("artifactCard.showMore")}</Button>
              )}
              {showGroups && categories.length > 0 && <>
                <h4 className="mb-2 mt-4 text-[13px] font-semibold text-ink">{t("plugins.catalog.byCategory")}</h4>
                <div className="grid gap-2.5 min-[901px]:grid-cols-2 min-[1101px]:grid-cols-3">
                  {categories.map(key => (
                    <button type="button" key={key} onClick={() => { setCategory(key); scrollRef.current?.focus(); }}
                      className="flex min-h-16 min-w-0 items-center gap-2 rounded-[14px] border border-hairline/50 bg-card px-3 text-left hover:bg-control">
                      <span className="min-w-0 flex-1 text-[14px] font-semibold text-ink">{t(`plugins.catalog.${key}`)}
                        <span className="block truncate text-[12.5px] font-normal text-ink-secondary">{full.filter(card => inCategory(card, key)).slice(0, 4).map(card => card.label).join(", ")}</span>
                      </span>
                      <ChevronRight size={14} className="text-ink-secondary" />
                    </button>
                  ))}
                </div>
              </>}
              {showGroups && catalog?.allApps === true && (
                <button type="button" onClick={() => { setBrowseAll(true); scrollRef.current?.focus(); }} className="mt-2.5 flex min-h-11 w-full items-center gap-3 rounded-xl border border-hairline/50 bg-card px-3 text-left text-sm font-semibold text-ink hover:bg-control">
                  <List size={16} />{compact ? sw("settings.apps.browse") : t("plugins.catalog.browse", { count: appCount })}<ChevronRight size={14} className="ml-auto" />
                </button>
              )}
            </div>
          )}
          {!browsing && (cards !== null || tab === "connected") && visible.length === 0 && !(query && searchResults.loading) && (
            <div className="flex min-h-56 flex-col items-center justify-center text-center">
              <div className="text-[14px] font-medium text-ink">
                {tab === "attention" ? t("plugins.catalog.noAttention") : tab !== "connected" || query || category ? t("plugins.catalog.empty")
                  : locked ? t("plugins.catalog.none") : connectedEmptyCopy.title}
              </div>
              <div className="mt-1 text-[12.5px] text-ink-secondary">
                {tab === "connected" && !locked && !query && !category && connectedEmptyCopy.description}
              </div>
              {tab === "connected" && lockState === "unlocked" && inventoryPhase === "error" && !unreachable && (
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
      </div>
  );
  return embedded ? content : <PluginsModal dialogRef={dialogRef} lockState={lockState} close={close}>{content}</PluginsModal>;
}
