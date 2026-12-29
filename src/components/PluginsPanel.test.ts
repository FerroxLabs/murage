// Which Composio account the app is talking to, and whether it says so.
//
// There are two, they hold different connections, and until this the app
// switched between them in silence. The managed broker's credentials arrive
// only from `electron/main.mjs` when `app.isPackaged`, so a person could
// connect eighteen toolkits in dev on their own key and watch every one of
// them disappear the first time they ran the packaged build. Not deleted —
// on the far side of a different Composio project under a different user id,
// showing an empty list identical to never having connected anything.
//
// Source assertions, because the panel is a 900-line component with no render
// harness and the thing worth pinning is the copy itself.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  connectedAppsLockState,
    FLUX_KEY_FIELD_SELECTOR,
  focusSettingsField,
  SHOWCASE_APPS,
} from "./ConnectedAppsLock";
import {
  connectedAppsNotices,
  CLOSED_LABEL_FORM,
  connectorActionLabel,
  connectorAuthorizeBody,
  connectorLabelFormAfter,
  connectorLabelFormCopy,
  connectorPanelFieldsFrom,
  connectorPrimaryAction,
  connectedTabSummary,
  EMPTY_CONNECTOR_PANEL_FIELDS,
  FLUXROUTER_BILLING_URL,
  expirePendingSignIn,
  formatLegacyCutoff,
  initialInventoryPhase,
  inventoryPhaseAfterAnswer,
  mergeCompleteConnectorStatus,
  migrationFromClaim,
  withoutAccount,
  PluginsPanel,
  preloadConnectedApps,
  type ConnectorPanelFields,
} from "./PluginsPanel";
import { ConnectLabelFormView, confirmedConnectLabel } from "./ConnectLabelForm";

/** The first element in a rendered tree that matches, walking function
 *  components' children as written (the form's view is hook-free). */
function findElement(node: ReactNode, match: (el: ReactElement<any>) => boolean): ReactElement<any> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<any>;
  if (match(el)) return el;
  return findElement(el.props?.children, match);
}

// The panel renders against a stubbed store so each key state can be painted
// without a harness. `api` is a spy: nothing in these renders may call it.
const storeStub = vi.hoisted(() => ({
  config: null as null | Record<string, unknown>,
  api: vi.fn(async () => { throw new Error("no request may leave the locked panel"); }),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: storeStub.api,
    useStore: () => ({ state: { ...original.initialState, config: storeStub.config }, dispatch: () => {} }),
  };
});

const here = dirname(fileURLToPath(import.meta.url));
// Source shapes are matched across lines: read them with LF endings whatever
// the checkout wrote (a Windows checkout with core.autocrlf is CRLF).
const source = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const panel = source(join(here, "PluginsPanel.tsx"));
const lockSource = source(join(here, "ConnectedAppsLock.tsx"));
const en = JSON.parse(readFileSync(join(here, "../locales/en.json"), "utf8")) as Record<string, string>;
const composio = source(join(here, "../../server/composio.ts"));

describe("pending OAuth recovery", () => {
  it("checks a pending authorization without a URL and continues only with its retained URL", () => {
    for (const hasAccounts of [false, true]) {
      const pending = { busy: false, included: false, pending: true, hasAccounts, failed: false };
      expect(connectorActionLabel("ready", { ...pending, canContinue: false })).toBe("Check status");
      expect(connectorActionLabel("ready", { ...pending, canContinue: true })).toBe("Continue");
      expect(connectorActionLabel("error", { ...pending, canContinue: false })).toBe("Unavailable");
    }
  });

  it("labels every new account before authorization, including the first, and keeps pending recovery", () => {
    const retained = "https://connect.composio.dev/link/slack";
    expect(connectorPrimaryAction({})).toBe("label-account");
    expect(connectorPrimaryAction({ pending: false, pendingUrl: retained })).toBe("label-account");
    expect(connectorPrimaryAction({ pending: true })).toBe("check-status");
    expect(connectorPrimaryAction({ pending: true, pendingUrl: retained })).toBe("continue");
  });

  it("authorizes a service only from the confirmed label form", () => {
    // Before #758 the first account called connect(card.slug) straight from
    // the button. Now the button only opens the label form, for the first
    // account as well as another one, and pressing it again closes it.
    const opened = connectorLabelFormAfter(CLOSED_LABEL_FORM, { type: "label-account", slug: "gmail" });
    expect(opened).toMatchObject({ slug: "gmail", initial: "", reconnect: null });
    expect(connectorLabelFormAfter(opened, { type: "label-account", slug: "gmail" })).toMatchObject({ slug: null, reconnect: null });
    // The authorize request carries the label the form confirmed, and only a
    // confirmed label fits it: a plain string, a default or a suggestion does not.
    const work = confirmedConnectLabel("  work  ")!;
    expect(connectorAuthorizeBody(opened, "gmail", work)).toEqual({ alias: "work" });
    // @ts-expect-error a label nobody confirmed cannot start a sign-in
    connectorAuthorizeBody(opened, "gmail", "work");
    expect(confirmedConnectLabel("   ")).toBeNull();
    expect(confirmedConnectLabel("x".repeat(65))).toBeNull();
  });

  it("makes a confirmed label only from the label form", () => {
    // The one producer of a ConfirmedConnectLabel in the app is the form; a
    // button that minted one, or a cast, would be a sign-in nobody confirmed.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) { walk(file); continue; }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
        const text = source(file);
        const mints = /\bconfirmedConnectLabel\(/.test(text) || /as ConfirmedConnectLabel\b/.test(text);
        if (mints && !/[\\/](components[\\/]ConnectLabelForm\.tsx|lib[\\/]connect-app\.ts)$/.test(file)) offenders.push(file);
      }
    };
    walk(join(here, ".."));
    expect(offenders).toEqual([]);
  });

  it("the shared label form confirms only a non-empty label, and Escape closes only the form", () => {
    const confirmed: string[] = [];
    const invalid: string[] = [];
    let cancelled = 0;
    const form = (draft: string) => ConnectLabelFormView({
      id: "gmail", service: "Gmail", initial: "", busy: false, compact: true,
      onConfirm: (alias) => confirmed.push(alias), onCancel: () => { cancelled += 1; },
      onInvalid: (message) => invalid.push(message),
      draft, setDraft: () => {}, problem: "", setProblem: () => {},
    });
    const submit = (draft: string) => findElement(form(draft), (el) => el.type === "form")!.props.onSubmit({ preventDefault() {} });
    submit("  work  ");
    submit("   ");
    expect(confirmed).toEqual(["work"]);
    expect(invalid).toEqual(["Enter a label for the account, such as work or personal."]);
    let stopped = false;
    for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) findElement(form("work"), (el) => el.type === "input")!.props.onKeyDown({ key: "Escape", nativeEvent, preventDefault() {}, stopPropagation() { stopped = true; } });
    expect([cancelled, stopped], "an input method's Escape drops its candidate, not the form").toEqual([0, false]);
    findElement(form("work"), (el) => el.type === "input")!.props.onKeyDown({ key: "Escape", nativeEvent: {}, preventDefault() {}, stopPropagation() { stopped = true; } });
    expect(cancelled).toBe(1);
    expect(stopped).toBe(true);
    // The dialog's type size, field length and wording.
    const markup = renderToStaticMarkup(form("work"));
    expect(markup).toContain('maxLength="64"');
    expect(markup).toContain('class="ml-14 mt-3"');
    expect(markup).toContain(">Continue</button>");
  });

  it("reconnects an account only through the confirmed label form", () => {
    // Reconnect opens the label form with that account's label filled in; it
    // starts nothing itself.
    const reconnecting = connectorLabelFormAfter(CLOSED_LABEL_FORM, { type: "reconnect", slug: "gmail", accountId: "ca_1", alias: "work" });
    expect(reconnecting).toMatchObject({ slug: "gmail", initial: "work", reconnect: { slug: "gmail", accountId: "ca_1" } });
    const work = confirmedConnectLabel("work")!;
    // The form sends the replaced account only for the row it was opened on.
    expect(connectorAuthorizeBody(reconnecting, "gmail", work)).toEqual({ alias: "work", reconnect: "ca_1" });
    expect(connectorAuthorizeBody(reconnecting, "slack", work)).toEqual({ alias: "work" });
    // Cancelling, a fresh label form, a server request for a label and a
    // started sign-in all drop it.
    for (const event of [
      { type: "cancel", slug: "gmail" },
      { type: "label-account", slug: "gmail" },
      { type: "label-account", slug: "slack" },
      { type: "needs-label", slug: "gmail" },
      { type: "close" },
    ] as const) {
      const next = connectorLabelFormAfter(reconnecting, event);
      expect(next.reconnect, event.type).toBeNull();
      expect(connectorAuthorizeBody(next, "gmail", work), event.type).toEqual({ alias: "work" });
    }
    // Cancel on another row leaves this row's form and its account alone.
    expect(connectorLabelFormAfter(reconnecting, { type: "cancel", slug: "slack" }).reconnect).toEqual({ slug: "gmail", accountId: "ca_1" });
    // Every opening starts the form again from its label.
    expect(connectorLabelFormAfter(reconnecting, { type: "needs-label", slug: "gmail" }).opened).toBeGreaterThan(reconnecting.opened);
  });

  it("words the first and an additional account label differently", () => {
    expect(connectorLabelFormCopy({ service: "Gmail", hasAccounts: false, reconnecting: false }))
      .toEqual({ hint: en["connectedApps.alias.firstHint"], label: "Label for the new Gmail account" });
    expect(connectorLabelFormCopy({ service: "Gmail", hasAccounts: true, reconnecting: false }))
      .toEqual({ hint: en["connectedApps.alias.anotherHint"], label: "Label for another Gmail account" });
    expect(connectorLabelFormCopy({ service: "Gmail", hasAccounts: true, reconnecting: true }).hint)
      .toBe("Confirm the label for the account you are reconnecting, then sign in again.");
    expect(en["connectedApps.alias.firstLabel"]).toBe("Label for the new {service} account");
    expect(en["connectedApps.alias.anotherLabel"]).toBe("Label for another {service} account");
  });

  it("keeps the previous account inventory when its current status cannot be read", () => {
    const previous = {
      gmail: { connected: true, pending: true, accounts: [{ id: "fixture-account", status: "ACTIVE" }] },
    };
    expect(mergeCompleteConnectorStatus(previous, {}, new Map(), new Map(), false)).toEqual(previous);
  });
});

describe("the connectors panel names its account", () => {
  it("says which service holds the apps", () => {
    expect(panel).not.toContain("Connected with your own key");
    expect(en["connectedApps.flux.legacyPlain"]).toBe("Connected through Murage's service.");
  });

  it("stops calling a permanent packaging gate a temporary outage", () => {
    // This is the sentence that sent someone looking for a block that did not
    // exist. Every dev run reaches it, and reaches it forever.
    expect(panel).not.toContain("temporarily unavailable");
    expect(en["connectedApps.flux.notInBuild"]).toContain("aren't available on this launch");
  });
});

describe("a key someone once pasted is never the one that gets used", () => {
  it("never reads the own key when choosing a broker", () => {
    // The single choke point. Every other consumer resolves through it, so
    // nothing in this file may look at the saved key at all.
    // The one allowed read says a key EXISTS, to show the quiet line.
    expect(composio.match(/composio\??\.apiKey/g) ?? []).toHaveLength(1);
    expect(composio).toContain("return Boolean(cfg.composio?.apiKey) ||");
    expect(composio).not.toContain("x-api-key");
    expect(composio).not.toContain("self-hosted");
  });

  it("leaves FluxRouter, then the Murage Worker, then nothing", () => {
    expect(composio).toContain("if (flux && !legacyIdentityLive) return flux;");
    expect(composio).toContain("if (legacy) return legacy;");
  });
});

// ── the move to FluxRouter, in the panel ───────────────────────────────
// These are the sentences a user reads at each stage of a migration they did
// not ask for. Getting one wrong means either a silent move of a device's
// private connections onto an account other people hold keys to, or a person
// staring at an empty list with no idea where their apps went.

const CUTOFF = "2026-12-15T00:00:00Z";

const fields = (over: Partial<ConnectorPanelFields> = {}): ConnectorPanelFields => ({
  ...EMPTY_CONNECTOR_PANEL_FIELDS,
  ...over,
  migration: { ...EMPTY_CONNECTOR_PANEL_FIELDS.migration, ...over.migration },
});

const notices = (
  input: { configured?: boolean; stale?: boolean; mode?: "managed" | "unavailable"; consentDismissed?: boolean; now?: number },
  panelFields: ConnectorPanelFields,
) => connectedAppsNotices({
  configured: input.configured ?? true,
  stale: input.stale ?? false,
  mode: input.mode ?? "managed",
  fields: panelFields,
  consentDismissed: input.consentDismissed,
  now: input.now,
});

const texts = (list: ReturnType<typeof connectedAppsNotices>) =>
  list.map((notice) => ("text" in notice ? notice.text : "body" in notice ? notice.body : "")).join(" | ");

describe("the connected-apps caption before the catalog answers", () => {
  // 0.1.60 Mac pass: on a Flux-connected install the Marketplace tab first
  // said "Connected through Murage's service." (read off the empty default
  // fields while the catalog loaded) and the Connected tab then said "through
  // your Flux Router account". Nothing is said until the fields are known.
  it("says nothing about the broker until the catalog has said which one it is", () => {
    expect(connectedAppsNotices({ configured: true, stale: false, mode: "managed", fields: EMPTY_CONNECTOR_PANEL_FIELDS, fieldsKnown: false })).toEqual([]);
    expect(texts(connectedAppsNotices({ configured: true, stale: false, mode: "managed", fields: fields({ broker: "flux", fluxBrokerEnabled: true, fluxConfigured: true }), fieldsKnown: true })))
      .toContain("Connected through your Flux Router account.");
  });
});

describe("the connected-apps call to action", () => {
  it("leaves the no-key state to the lock rather than a notice line", () => {
    // Sean 2026-09-11: the whole panel is locked until a key exists. The
    // notices never see this state, because the locked panel does not fetch
    // the catalog they are derived from.
    expect(notices({ configured: false }, fields({ fluxBrokerEnabled: true }))).toEqual([]);
    expect(panel).not.toContain("flux-cta");
    // "enable-flux" must still land on Models, where FluxRouter actually lives.
    expect(panel).toContain('{ type: "toggleAppSettings", open: true, section: "models", anchor: "flux-router-key" }');
  });

  it("does not offer a door this build does not have", () => {
    // Every dev run, and any release where the URL constant is still empty.
    const [only] = notices({ configured: false }, fields());
    expect(only).toMatchObject({ kind: "line", tone: "warning" });
    expect(texts([only])).toContain("aren't available on this launch");
  });

  it("says 'not reachable', not 'not set up', when FluxRouter is connected but down", () => {
    const [line] = notices({ configured: false }, fields({ fluxBrokerEnabled: true, fluxConfigured: true }));
    expect(texts([line])).toBe("Connected apps can't be reached right now");
  });

  it("offers Try again on the unreachable line, so nobody waits on a timer", () => {
    const [line] = notices({ configured: false }, fields({ fluxBrokerEnabled: true, fluxConfigured: true }));
    expect(line).toMatchObject({ kind: "line", action: { id: "retry", label: en["connectedApps.flux.retry"] } });
    expect(en["connectedApps.flux.retry"]).toBe("Try again");
    expect(panel).toMatch(/action === "retry"[\s\S]{0,300}loadCatalogRef\.current\?\.\(true\)/);
  });

  it("asks again by itself when the network returns, the window wakes, and every 20 seconds", () => {
    expect(panel).toMatch(/addEventListener\("online"/);
    expect(panel).toMatch(/addEventListener\("visibilitychange"/);
    expect(panel).toMatch(/RECOVERY_POLL_MS = 20_000/);
    expect(panel).toMatch(/setInterval\([\s\S]{0,120}RECOVERY_POLL_MS/);
  });

  it("stays quiet while the panel is showing a remembered inventory", () => {
    // No key is reported and nobody has said whether the saved keys could be
    // read: the page does not blame a missing key (murage #29).
    expect(notices({ configured: false, stale: true }, fields({ fluxBrokerEnabled: true }))).toEqual([]);
  });

  it("offers no own-key way out when this build has no Flux broker", () => {
    const list = notices({ configured: false }, fields({ fluxBrokerEnabled: false }));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "line", tone: "warning", text: en["connectedApps.flux.notInBuild"] });
    expect(list[0]).not.toHaveProperty("action");
  });
});

describe("each FluxRouter key problem gets its own sentence", () => {
  it.each([
    // The ceiling is a ceiling: this line no longer promises that buying
    // credit lifts it, only where to look.
    ["flux_key_budget_exhausted", "used its allowance for this month", "billing"],
    ["flux_key_expired", "Reconnect Flux Router", "enable-flux"],
    ["flux_key_invalid", "Reconnect Flux Router", "enable-flux"],
    ["flux_key_blocked", "support@fluxrouter.ai", undefined],
  ])("explains %s", (tokenError, fragment, action) => {
    const [notice] = notices({ configured: false }, fields({ fluxBrokerEnabled: true, fluxConfigured: true, migration: { state: "none", legacyUntil: null, tokenError } }));
    expect(texts([notice])).toContain(fragment);
    expect("action" in notice ? notice.action?.id : undefined).toBe(action);
  });

  it("says another device took over, with a Reconnect button, when this token was pushed out", () => {
    const tokenError = "token_taken_over";
    for (const configured of [false, true]) {
      const list = notices({ configured }, fields({ broker: "flux", fluxBrokerEnabled: true, fluxConfigured: true, migration: { state: "none", legacyUntil: null, tokenError } }));
      const notice = list.find((item) => item.kind === "line" && item.text === en["connectedApps.flux.takenOver"]);
      expect(notice).toMatchObject({ kind: "line", tone: "warning", action: { id: "reconnect", label: en["connectedApps.flux.reconnect"] } });
    }
    expect(en["connectedApps.flux.takenOver"]).not.toMatch(/—|\bsafe|safety|composio|\$/i);
    expect(panel).toMatch(/action === "reconnect"[\s\S]{0,400}reconnectConnectedApps/);
  });

  it("keeps the budget sentence but drops the billing button inside the phone app", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) MurageApp/1.0.0 (ios)" });
    try {
      const tokenError = "flux_key_budget_exhausted";
      const [notice] = notices({ configured: false }, fields({ fluxBrokerEnabled: true, fluxConfigured: true, migration: { state: "none", legacyUntil: null, tokenError } }));
      expect(texts([notice])).toContain("used its allowance for this month");
      expect(notice).not.toHaveProperty("action");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("points the budget case at the billing page rather than at settings", () => {
    expect(FLUXROUTER_BILLING_URL).toBe("https://fluxrouter.ai/auth/sign-in?return_to=%2Fdashboard%2Fbilling");
  });

  it("opens the billing page through openExternalPage (behind the X1 purchase predicate), so desktop, Cloud and phone reach the system browser", () => {
    expect(panel).toMatch(/action === "billing"\) \{[\s\S]*?void openPurchasePage\(\(\) => openExternalPage\(FLUXROUTER_BILLING_URL, t\("modelSignIn.error.browser"\)\)\)\s*\.catch\(\(\) => setError\(t\("modelSignIn.error.browser"\)\)\)/);
    expect(panel).not.toMatch(/window\.open\(FLUXROUTER_BILLING_URL/);
  });
});

describe("while the Murage Worker still holds the apps", () => {
  const legacy = (over: Partial<ConnectorPanelFields["migration"]> = {}) =>
    fields({ broker: "legacy", fluxBrokerEnabled: true, migration: { state: "legacy", legacyUntil: CUTOFF, ...over } });

  it("names the deadline and the way to keep the apps past it", () => {
    const text = texts(notices({}, legacy()));
    expect(text).toContain("Connected through Murage's service, which ends");
    expect(text).toContain(formatLegacyCutoff(CUTOFF)!);
    const [line] = notices({}, legacy());
    expect("action" in line ? line.action?.id : undefined).toBe("enable-flux");
  });

  it("drops the deadline clause rather than printing a broken date", () => {
    expect(formatLegacyCutoff(null)).toBeNull();
    expect(formatLegacyCutoff("next tuesday")).toBeNull();
    expect(texts(notices({}, legacy({ legacyUntil: null })))).toContain(en["connectedApps.flux.legacyNoDate"]);
  });

  it("asks before moving a shared account, and says what sharing means", () => {
    // This is the consent gate. A dashboard-minted team key names an account
    // every key holder can use, and the move cannot be undone from the app.
    const [consent] = notices({}, legacy({ state: "offered", accountKind: "shared" }));
    expect(consent).toMatchObject({ kind: "consent" });
    expect(texts([consent])).toBe(
      "Move your connected apps to Flux Router. Anyone using this Flux Router account's keys will be able to use them. This can't be undone from the app.",
    );
    expect("actions" in consent ? consent.actions.map((a) => a.id) : []).toEqual(["claim", "keep-legacy"]);
    // The button is the only trigger, and it runs in the main process.
    expect(panel).toContain("claimLegacyComposio");
  });

  it("lets someone put the consent block away without moving anything", () => {
    const [first] = notices({}, legacy({ state: "offered" }));
    expect(first.kind).toBe("consent");
    const kept = notices({ consentDismissed: true }, legacy({ state: "offered" }));
    expect(kept.every((notice) => notice.kind !== "consent")).toBe(true);
    expect(texts(kept)).toContain("Connected through Murage's service");
  });

  it("says a failed move is being retried rather than leaving it silent", () => {
    expect(texts(notices({}, legacy({ state: "pending" })))).toContain("Murage will keep trying");
  });

  it.each([
    ["account_already_claimed", "already holds connected apps from another install"],
    ["account_has_connections", "already has its own connected apps"],
    ["install_already_claimed", "support@fluxrouter.ai"],
    ["claims_closed", "window to move connected apps has closed"],
    [undefined, "couldn't be moved to this Flux Router account"],
  ])("explains the %s conflict and what still works", (code, fragment) => {
    const list = notices({}, legacy({ state: "claim-conflict", code, installationId: "install-1" }));
    expect(texts(list)).toContain(fragment);
    expect(list[0]).toMatchObject({ kind: "line", tone: "warning" });
  });

  it("quotes the install id so support can find the row", () => {
    const text = texts(notices({}, legacy({ state: "claim-conflict", code: "install_already_claimed", installationId: "install-77" })));
    expect(text).toContain("install-77");
  });

  it("tells the victim of a stolen install token where their apps went", () => {
    const list = notices({}, legacy({ state: "moved-elsewhere", installationId: "install-77" }));
    expect(texts(list)).toContain("moved to a Flux Router account that isn't this one");
    expect(texts(list)).toContain("install-77");
    // Nothing else: the apps are not reachable here, so a deadline for them
    // would be beside the point.
    expect(list).toHaveLength(1);
  });

  it("keeps the deadline line plain in a build with no FluxRouter broker", () => {
    const text = texts(notices({}, fields({ broker: "legacy", migration: { state: "legacy", legacyUntil: CUTOFF } })));
    expect(text).toBe("Connected through Murage's service.");
  });
});

describe("once FluxRouter holds the apps", () => {
  const flux = (over: Partial<ConnectorPanelFields> = {}) =>
    fields({ broker: "flux", fluxBrokerEnabled: true, fluxConfigured: true, ...over });

  it("names the account, and warns when other people can use it", () => {
    const shared = texts(notices({}, flux({ migration: { state: "claimed", legacyUntil: null, accountKind: "shared" } })));
    expect(shared).toContain("Connected through your Flux Router account.");
    expect(shared).toContain("Anyone using this Flux Router account's keys can use these connected apps.");

    const personal = texts(notices({}, flux({ migration: { state: "claimed", legacyUntil: null, accountKind: "personal" } })));
    expect(personal).not.toContain("Anyone using");
  });

  it("shows what is left of the free daily allowance, and nothing when funded", () => {
    expect(texts(notices({}, flux({ freeRunsRemainingToday: 12 })))).toContain("12 runs left today.");
    expect(texts(notices({}, flux({ freeRunsRemainingToday: 0 })))).toContain("0 runs left today.");
    expect(texts(notices({}, flux({ freeRunsRemainingToday: null })))).not.toContain("runs left");
  });

  it("confirms a completed move for a day and then stops mentioning it", () => {
    const at = "2026-09-11T00:00:00Z";
    const migration = { state: "claimed" as const, legacyUntil: null, at };
    const fresh = texts(notices({ now: Date.parse(at) + 3_600_000 }, flux({ migration })));
    expect(fresh).toContain("Your connected apps moved to Flux Router.");
    const later = texts(notices({ now: Date.parse(at) + 25 * 3_600_000 }, flux({ migration })));
    expect(later).not.toContain("moved to Flux Router");
  });
});

describe("reading what the server sent", () => {
  it("falls back to a safe shape for a response from an older harness", () => {
    expect(connectorPanelFieldsFrom(undefined)).toEqual(EMPTY_CONNECTOR_PANEL_FIELDS);
    expect(connectorPanelFieldsFrom({ broker: "nonsense" } as never)).toEqual(EMPTY_CONNECTOR_PANEL_FIELDS);
    expect(connectorPanelFieldsFrom({ broker: "flux", fluxConfigured: true, freeRunsRemainingToday: 3 })).toMatchObject({
      broker: "flux",
      fluxConfigured: true,
      freeRunsRemainingToday: 3,
    });
  });

  it("paints the claim button's own answer without waiting for a refetch", () => {
    expect(migrationFromClaim({ state: "claimed", at: "2026-09-11T00:00:00Z" }, CUTOFF)).toEqual({
      state: "claimed",
      legacyUntil: CUTOFF,
      at: "2026-09-11T00:00:00Z",
    });
    expect(migrationFromClaim({ state: "conflict", code: "account_has_connections", installationId: "install-1" }, null)).toEqual({
      state: "claim-conflict",
      legacyUntil: null,
      code: "account_has_connections",
      installationId: "install-1",
    });
    expect(migrationFromClaim(null, CUTOFF)).toEqual({ state: "none", legacyUntil: CUTOFF });
  });
});

// ── the lock ──────────────────────────────────────────────────────────
// Sean 2026-09-11: the connected-apps screen is greyed out until a FluxRouter
// key or a Composio key of the person's own exists, and the grey is the
// offer. What is pinned: the three key states, the exact copy, the static
// showcase, and that the locked panel sends nothing anywhere.

const noKeys = { composio: { configured: false, mode: "unavailable" as const }, flux: { configured: false } };
const fluxKey = { composio: { configured: false, mode: "unavailable" as const }, flux: { configured: true } };
// Someone who once saved a key of their own: it is kept, unused, so they look like no key at all.
const oldOwnKey = { composio: { configured: false, mode: "unavailable" as const, ownKeyRetired: true }, flux: { configured: false } };

const render = (config: typeof storeStub.config) => {
  storeStub.config = config;
  storeStub.api.mockClear();
  return renderToStaticMarkup(createElement(PluginsPanel));
};

describe("the connected-apps lock", () => {
  it("locks with no key, and opens for a Flux key", () => {
    expect(connectedAppsLockState(noKeys)).toBe("locked");
    expect(connectedAppsLockState(fluxKey)).toBe("unlocked");
    // An old own key opens nothing: connected apps run through Flux Router only.
    expect(connectedAppsLockState(oldOwnKey)).toBe("locked");
    // A FluxRouter key whose broker is not ready yet is still a key: the
    // panel's own "not reachable" line owns that case, not the lock.
    expect(connectedAppsLockState({ composio: { configured: false, mode: "unavailable" }, flux: { configured: true } })).toBe("unlocked");
    // The Murage Worker still holding the apps counts as configured.
    expect(connectedAppsLockState({ composio: { configured: true, mode: "managed" } })).toBe("unlocked");
  });

  it("does not guess before GET /api/config has answered", () => {
    expect(connectedAppsLockState(null)).toBe("unknown");
    expect(connectedAppsLockState(undefined)).toBe("unknown");
  });

  it("stands down when the credential store could not be read, so a remembered inventory stays visible", () => {
    expect(connectedAppsLockState(noKeys, { stale: true })).toBe("unlocked");
    expect(connectedAppsLockState(noKeys, { stale: false })).toBe("locked");
  });

  it("says exactly what unlocking buys, in English, under connectedApps.lock.*", () => {
    expect(en["connectedApps.lock.title"]).toBe("Connect your apps");
    expect(en["connectedApps.lock.body"]).toBe(
      "Connect 1,600+ apps, like Gmail, Slack and Notion. Add your Flux Router key to unlock them.",
    );
    expect(render(noKeys)).toContain(en["connectedApps.lock.body"]);
    expect(Object.entries(en).filter(([, value]) => /\d+\+ (?:more |)apps|and \d+\+ more/.test(value))).toEqual([
      ["connectedApps.lock.body", en["connectedApps.lock.body"]],
      ["connectedApps.flux.ctaBody", en["connectedApps.lock.body"]],
    ]);
    expect(en["connectedApps.lock.body"]).not.toMatch(/daily allowance/i);
    expect(en["connectedApps.lock.button"]).toBe("Add Flux Router key");
    expect(Object.hasOwn(en, "connectedApps.lock.ownKey")).toBe(false);
    expect(Object.hasOwn(en, "connectedApps.flux.ctaByok")).toBe(false);
    expect(en["connectedApps.ownKeyRetired"]).toBe("Connected apps now run through Flux Router. Reconnect your apps here.");
    // The old notice-line CTA strings stay in en.json unreferenced until the locale
    // regeneration lane prunes them; the "flux-cta" notice kind itself is gone (see above).
  });

  it("paints the offer over a dimmed, inert showcase when there is no key", () => {
    const html = render(noKeys);
    expect(html).toContain('data-connected-apps-lock=""');
    expect(html).toContain("Connect your apps");
    expect(html).toContain("Add Flux Router key");
    expect(html).not.toMatch(/own key/i);
    // One headline, one line, one primary action.
    expect(html.match(/data-connected-apps-lock-primary/g)).toHaveLength(1);
    expect(html.match(/<h3 /g)).toHaveLength(1);
    // The showcase is scenery: hidden from assistive tech, out of the tab
    // order, and it takes no pointer.
    expect(html).toMatch(/aria-hidden="true" inert="" class="pointer-events-none select-none opacity-35 blur-\[1\.5px\]"/);
    for (const app of SHOWCASE_APPS) expect(html).toContain(`>${app}<`);
    // Nothing of the live panel is behind the glass: no catalog loading
    // line, no search, no marketplace tabs, no refresh button.
    expect(html).not.toContain("Loading catalog");
    expect(html).not.toContain("Search apps");
    expect(html).not.toContain("Marketplace");
    expect(html).not.toContain("Refresh connections");
  });

  it("leaves the inert app tiles blank instead of inventing coloured initials", async () => {
    const { createRequire } = await import("node:module");
    const { JSDOM } = createRequire(import.meta.url)("jsdom");
    const panel: DocumentFragment = JSDOM.fragment(render(noKeys));
    const tiles = panel.querySelectorAll<HTMLElement>("[inert] .grid > div > :first-child");
    expect(tiles).toHaveLength(SHOWCASE_APPS.length);
    for (const tile of tiles) {
      expect(tile.textContent).toBe("");
      expect(tile.style.background).toBe("");
      expect(tile.classList.contains("bg-hairline")).toBe(true);
    }
  });

  it("is the normal panel once a Flux key exists", () => {
    for (const config of [fluxKey]) {
      const html = render(config);
      expect(html).not.toContain("data-connected-apps-lock");
      expect(html).toContain("Search apps");
      expect(html).toContain("Refresh connections");
    }
  });

  it("shows a person with an old own key the Flux flow and exactly one quiet line", () => {
    const html = render(oldOwnKey);
    expect(html).toContain('data-connected-apps-lock=""');
    expect(html).toContain("Add Flux Router key");
    expect(html.split("data-own-key-retired").length - 1).toBe(1);
    expect(html).toContain("Connected apps now run through Flux Router. Reconnect your apps here.");
    // No own-key way in, no dialog, no mention of the service behind the catalog.
    expect(html).not.toMatch(/own key|Advanced|composio/i);
    // The panel is the one dialog; the line adds none.
    expect(html.split('role="dialog"').length - 1).toBe(1);
    expect(storeStub.api).not.toHaveBeenCalled();
  });

  it("says nothing extra to anyone else; the line outlives a healthy broker until an app is connected", () => {
    expect(render(noKeys)).not.toContain("data-own-key-retired");
    expect(render(fluxKey)).not.toContain("data-own-key-retired");
    const connected = { composio: { configured: true, mode: "managed" as const, broker: "flux" as const, ownKeyRetired: true }, flux: { configured: true } };
    // Flux answers but nothing is connected yet (the static render has no inventory): still shown.
    expect(render(connected)).toContain("data-own-key-retired");
  });

  it("waits, and fetches nothing, until the config answer exists", () => {
    const html = render(null);
    expect(html).not.toContain("data-connected-apps-lock");
    expect(html).toContain(en["connectedApps.lock.loading"]);
    expect(html).not.toContain("Search apps");
  });

  it("never fetches the catalog or the inventory while locked", () => {
    // The showcase is a static list: no request of any kind leaves the lock.
    expect(SHOWCASE_APPS).toHaveLength(24);
    expect(SHOWCASE_APPS).toEqual([
      "Gmail", "Google Calendar", "Google Drive", "Slack", "Notion", "GitHub", "Linear", "Jira", "Trello", "HubSpot",
      "Salesforce", "Stripe", "Shopify", "Airtable", "Discord", "Telegram", "X", "LinkedIn", "YouTube", "Dropbox",
      "Zoom", "Calendly", "Asana", "Todoist",
    ]);
    expect(lockSource).not.toMatch(/\bfetch\(|\bapi\(|https?:\/\/|<img/);
    // The panel's two requests — the catalog and the inventory — sit behind
    // the one gate, in the one effect, and that effect re-runs when a key
    // is saved (the config frame flips `lockState`).
    // 0.1.61: the catalog is the cached first paint plus the checked answer
    // (loadCatalog), both started from the same gated effect.
    expect(panel).toMatch(
      /useEffect\(\(\) => \{\n\s+if \(lockState !== "unlocked"\) return;\n\s+let alive = true;\n\s+void loadConnectionInventory\(\);[\s\S]*?api\("\/api\/connectors\/catalog\/cached"\)[\s\S]*?void loadCatalog\(\);[\s\S]*?\}, \[lockState, loadConnectionInventory, loadCatalog\]\);/,
    );
    expect(panel.match(/api\(`\/api\/connectors\/catalog\$\{/g)).toHaveLength(1);
    expect(panel.match(/loadCatalog\(\)/g)?.length).toBeGreaterThanOrEqual(1);
    // search as you type is behind the same gate
    expect(panel).toMatch(/if \(lockState !== "unlocked" \|\| tab !== "marketplace" \|\| !query\)/);
    // The locked panel listens for the app's own warm-up request; it never
    // starts one. `pendingConnectedApps` only returns what is in flight.
    expect(panel).toMatch(/if \(lockState === "unlocked"\) return;[\s\S]{0,200}pendingConnectedApps\(\)\?\.then/);
    expect(source(join(here, "../lib/connected-apps-preload.ts"))).toMatch(/export function pendingConnectedApps\(\)[^{]*\{\n\s+return connectorStatusRequest;\n\}/);
    // The header refresh button, which would fetch, is not offered while locked.
    expect(panel).toContain('{surface === "apps" && lockState === "unlocked" && (');
    // And the render did not call `api` at all (effects do not run in a
    // static render, so this pins the render path, not the effect gate).
    render(noKeys);
    expect(storeStub.api).not.toHaveBeenCalled();
  });

  it("lands the cursor in the key field the button names", () => {
    expect(FLUX_KEY_FIELD_SELECTOR).toBe('input[name="flux-router-key"]:not([disabled])');
    // The one button goes to Models (where the Flux key lives), with the
    // field focus queued behind the dialog opening.
    expect(panel).toMatch(/const addFluxKey = useCallback[\s\S]*?section: "models", anchor: "flux-router-key" \}\);\n\s+focusSettingsField\(FLUX_KEY_FIELD_SELECTOR\);/);
    expect(panel).not.toContain("addOwnKey");
    // The lock's button is the first thing the keyboard reaches.
    expect(panel).toContain('initialFocus: lockState === "locked" ? "[data-connected-apps-lock-primary]" : "input"');
  });

  it("focuses a field that already exists, and gives up quietly where there is no document", () => {
    const focused: string[] = [];
    const field = { focus: () => focused.push("field"), scrollIntoView: () => focused.push("scroll") };
    const doc = { querySelector: (selector: string) => (selector === FLUX_KEY_FIELD_SELECTOR ? field : null), body: null } as unknown as Document;
    const stop = focusSettingsField(FLUX_KEY_FIELD_SELECTOR, { doc });
    expect(focused).toEqual(["scroll", "field"]);
    stop();
    // Nothing found and no body to observe: a bounded timer, then nothing.
    const cancel = focusSettingsField("input[name=\"nothing-here\"]", { doc, timeoutMs: 1 });
    cancel();
    expect(focused).toEqual(["scroll", "field"]);
  });
});

// The Murage Worker's retirement. Once it has ended, people whose apps lived
// there have to reconnect them through FluxRouter, and every surface they can
// land on has to say so in plain words instead of "try again shortly".
describe("when Murage's original connected-apps service has retired", () => {
  const retired = { state: "legacy-retired" as const, legacyUntil: CUTOFF };

  it("tells a FluxRouter user to reconnect their apps here", () => {
    const list = notices({}, fields({ broker: "flux", fluxBrokerEnabled: true, fluxConfigured: true, migration: retired }));
    expect(texts(list)).toContain(en["connectedApps.flux.legacyRetired"]);
    expect(list.find((notice) => "text" in notice && notice.text === en["connectedApps.flux.legacyRetired"])).toMatchObject({ tone: "warning" });
  });

  it("says the old service has ended, not only that FluxRouter is unreachable", () => {
    const list = notices({ configured: false }, fields({ fluxBrokerEnabled: true, fluxConfigured: true, migration: retired }));
    expect(texts(list)).toBe(`${en["connectedApps.flux.legacyRetired"]} | Connected apps can't be reached right now`);
  });

  it("puts the retirement on the lock when there is no FluxRouter key yet", () => {
    const html = render({ ...noKeys, composio: { ...noKeys.composio, migration: retired } }).replaceAll("&#x27;", "'");
    expect(html).toContain('data-connected-apps-lock=""');
    expect(html).toContain(en["connectedApps.lock.retiredTitle"]);
    expect(html).toContain(en["connectedApps.lock.retiredBody"]);
    expect(html).not.toContain(en["connectedApps.lock.title"]);
    // Still one way forward: the FluxRouter key.
    expect(html).toContain("Add Flux Router key");
    expect(html.match(/data-connected-apps-lock-primary/g)).toHaveLength(1);
  });

  it("keeps the ordinary offer on the lock for everyone else", () => {
    expect(render(noKeys)).toContain(en["connectedApps.lock.title"]);
  });

  it("says it in one or two plain sentences that name Flux Router", () => {
    for (const key of ["connectedApps.flux.legacyRetired", "connectedApps.lock.retiredBody"]) {
      const copy = en[key];
      expect(copy).toContain("Flux Router");
      expect(copy).toMatch(/retired/);
      expect(copy.split(/(?<=\.)\s+/).length).toBeLessThanOrEqual(2);
    }
  });
});

// Linux customer pass, 0.1.60: the Connected tab said 12 while the bot,
// asked, listed 11 apps. The tab counted every status entry with an account
// in any state, plus plumbing the list never shows; the bot can use only the
// apps with an account that works.
describe("the Connected tab's count", () => {
  const card = (slug: string) => ({ slug, label: slug, blurb: "", logo: null, domain: null });
  const cards = ["gmail", "github", "slack", "notion"].map(card);
  it("counts the apps a bot can use, and says how many more are not ready", () => {
    const summary = connectedTabSummary({
      gmail: { connected: true, accounts: [{ id: "a", status: "ACTIVE" }, { id: "b", status: "ACTIVE" }] },
      github: { connected: true, accounts: [{ id: "c", status: "ACTIVE" }] },
      slack: { connected: false, status: "EXPIRED", accounts: [{ id: "d", status: "EXPIRED" }] },
      composio_search: { connected: true },
      notion: { connected: false },
    });
    expect(summary).toEqual({ ready: 2, notReady: 1, note: "1 more app is not ready yet. Finish connecting it or reconnect it below." });
  });
  it("says nothing extra when every connection works", () => {
    expect(connectedTabSummary({ gmail: { connected: true } }).note).toBe("");
    expect(connectedTabSummary({ gmail: { connected: true }, composio: { connected: true } }).ready).toBe(1);
  });
  // 0.1.61 L17 Part B: the count came from the loaded cards, so with the
  // featured list showing, six of the owner's thirteen were not counted.
  it("counts every connection in the inventory, loaded card or not", () => {
    const owner = ["gmail", "googlesuper", "googlecalendar", "stripe", "stripe_mcp", "supabase", "calendly", "dropbox", "slack", "slackbot", "discord", "github"];
    const status = Object.fromEntries(owner.map(slug => [slug, { connected: true, accounts: [{ id: `ca_${slug}`, status: "ACTIVE" }] }]));
    const summary = connectedTabSummary({ ...status, freshdesk: { connected: false, status: "EXPIRED", accounts: [{ id: "ca_fd", status: "EXPIRED" }] } });
    expect(summary.ready).toBe(12);
    expect(summary.notReady).toBe(1);
    void cards;
  });
});

// Windows customer pass, 0.1.60 (D9): the first open after an update said
// "No connected apps yet" and the Marketplace offered Connect on apps that
// were connected, until Refresh. The inventory had been warmed before the
// connection backend was ready, and its empty answer was kept as the truth.
describe("an inventory read before the connection backend is ready", () => {
  it("is not kept as the truth, so the next open asks again", async () => {
    const answers = [
      { configured: false, credentialStore: "ok", services: {} },
      { configured: true, credentialStore: "ok", services: { gmail: { connected: true, accounts: [{ id: "a", status: "ACTIVE" }] } } },
    ];
    storeStub.api.mockImplementation(async () => answers.shift() as never);
    try {
      const early = await preloadConnectedApps(true);
      expect(early).toMatchObject({ authoritative: false, backendReady: false });
      const next = await preloadConnectedApps();
      expect(next.authoritative).toBe(true);
      expect(Object.keys(next.services)).toEqual(["gmail"]);
    } finally {
      storeStub.api.mockImplementation(async () => { throw new Error("no request may leave the locked panel"); });
    }
  });

  it("keeps the panel checking, not empty, while it waits for the backend", () => {
    expect(panel).toMatch(/backendReady === false[\s\S]{0,400}setInventoryPhase\("loading"\)/);
  });
});

// Cross-audit round 1 (gpt-6-astra, 2026-09-27). The panel has no render
// harness, so these pin the fixed shapes; the logic they call is tested in
// src/lib/app-catalog.test.ts and server/app-catalog.test.ts.
describe("audit round 1, renderer", () => {
  const rows = source(join(here, "VirtualRows.tsx"));
  it("A2: a fallback page is never taken for the whole list, and All apps starts again after a Retry", () => {
    expect(panel).toMatch(/if \(r\?\.source === "curated"\) \{[\s\S]{0,200}failed: true/);
    expect(panel).toMatch(/current\.failed \? \{ items: \[\], next: null/);
    expect(panel).toContain("The full list of apps is not available yet.");
  });
  it("A3: a search over featured apps only, or a failed one, says so with Retry and runs again when the catalog changes", () => {
    expect(panel).toContain("Searching featured apps only while the full list loads.");
    expect(panel).toContain("Search could not reach the full list of apps.");
    expect(panel).toMatch(/\}, \[lockState, tab, query, searchAgain\]\);/);
  });
  it("A5: no catalog is carried across opens, and only the newest request paints", () => {
    expect(panel).not.toMatch(/^let lastCatalog/m);
    expect(panel).toMatch(/if \(!mounted\.current \|\| request !== catalogRequest\.current\) return;/);
  });
  it("A8: a width change measures every row again", () => {
    expect(rows).toMatch(/if \(next\.width !== current\.width\) heights\.current\.clear\(\);/);
  });
  it("A10: the Browse all count is the count label, not a split claim", () => {
    expect(panel).toContain("const browseAllParts = appCountParts(catalog?.total);");
    expect(panel).not.toMatch(/\.split\(","\)\[0\]/);
  });
});

// 0.1.62, Bug 3: a remembered inventory is a usable one. The panel used to sit
// on "Checking…" with every button disabled until the broker answered, even
// when the last known list was already painted from localStorage.
describe("a remembered inventory is usable at once", () => {
  const remembered = { gmail: { connected: true } };

  it("opens ready when only localStorage remembers the list (module cache empty)", () => {
    expect(initialInventoryPhase(null, remembered)).toBe("ready");
    expect(connectorActionLabel(initialInventoryPhase(null, remembered), { busy: false, included: false, canContinue: false, hasAccounts: true, failed: false })).not.toBe("Checking…");
  });

  it("opens ready when this window already fetched", () => {
    expect(initialInventoryPhase({}, null)).toBe("ready");
  });

  it("still says checking on a first ever open, with nothing remembered", () => {
    expect(initialInventoryPhase(null, null)).toBe("loading");
  });

  it("keeps remembered buttons enabled when the answer is not authoritative", () => {
    expect(inventoryPhaseAfterAnswer({ authoritative: false, hasRemembered: true })).toBe("ready");
    expect(inventoryPhaseAfterAnswer({ authoritative: false, hasRemembered: false })).toBe("error");
    expect(inventoryPhaseAfterAnswer({ authoritative: true, hasRemembered: false })).toBe("ready");
  });

  it("shows a quiet refreshing state while the server revalidates", () => {
    expect(panel).toMatch(/revalidating[\s\S]{0,200}animate-spin/);
  });
});

describe("a disconnected account never outlives the disconnect", () => {
  const status = { gmail: { connected: true, accounts: [{ id: "a", status: "ACTIVE" }, { id: "b", alias: "work", status: "ACTIVE" }] } };

  it("drops the app when its last account goes", () => {
    expect(withoutAccount({ gmail: { connected: true, accounts: [{ id: "a", status: "ACTIVE" }] } }, "gmail", "a")).toEqual({});
  });

  it("keeps the app connected while another account remains", () => {
    const next = withoutAccount(status, "gmail", "a");
    expect(next.gmail.accounts).toEqual([{ id: "b", alias: "work", status: "ACTIVE" }]);
    expect(next.gmail.connected).toBe(true);
  });

  it("rewrites the copy kept for the next launch", () => {
    expect(panel).toMatch(/withoutAccount\(statusRef\.current, slug, accountId\);\s*writeCachedInventory\(next/);
  });
});

describe("the panel's sign-in wait ends in words, not a spinner", () => {
  it("turns a pending app whose poll ran out into an expired link", () => {
    const status = { gmail: { connected: false, pending: true, status: "INITIATED", accounts: [{ id: "a", status: "INITIATED" }] } };
    expect(expirePendingSignIn(status, "gmail").gmail).toMatchObject({ connected: false, pending: false, status: "EXPIRED" });
  });

  it("leaves a connected app, and an app that is not pending, alone", () => {
    const connected = { gmail: { connected: true, pending: false, status: "ACTIVE" } };
    expect(expirePendingSignIn(connected, "gmail")).toBe(connected);
    expect(expirePendingSignIn({}, "gmail")).toEqual({});
  });

  it("polls for the link's whole life, then calls expirePendingSignIn", () => {
    expect(panel).toMatch(/PANEL_SIGN_IN_POLLS = 120/);
    expect(panel).toMatch(/\+\+tries >= PANEL_SIGN_IN_POLLS[\s\S]{0,500}expirePendingSignIn/);
  });
});

it("hold_expires_locally_and_has_an_accessible_absolute_time", async () => {
  const { connectedAppsAdmissionTime } = await import("./PluginsPanel");
  const now = Date.parse("2026-11-01T12:00:00Z"), retryAt = now + 7200_000;
  expect(connectedAppsAdmissionTime({ outcome: "held", reason: "rate_limited", retryAt }, now)).toBeTruthy();
  expect(connectedAppsAdmissionTime({ outcome: "held", reason: "rate_limited", retryAt }, retryAt)).toBeNull();
  const source = readFileSync(new URL("./PluginsPanel.tsx", import.meta.url), "utf8");
  expect(source).toContain('dateTime={new Date(admission!.retryAt!).toISOString()}');
  expect(source).toContain('result.outcome === "held"');
  expect(source).toContain('admissionHeld && (action.id === "claim" || action.id === "reconnect")');
});

it("T6 recovery failure has exact plain copy and the existing reconnect Retry action", async () => {
  const { connectedAppsRecoveryMessage } = await import("./PluginsPanel");
  expect(connectedAppsRecoveryMessage({ outcome: "failed", reason: "credential_recovery_failed", attempted: false })).toBe("Connected apps recovery could not finish. Try again.");
  expect(connectedAppsRecoveryMessage({ outcome: "held", reason: "rate_limited", retryAt: Date.now() + 1000 })).toBeNull();
  expect(panel).toContain('runNoticeAction("reconnect")');
});


// Owners: composio-429-j owns the recovery UI producer and desktop lifecycle consumer.
it("J rendered recovery Retry uses owner admission and deletes one exhausted inactive capability without a second mint", async () => {
  const { installDOMHarness, mount, settle } = await import("../testing/dom-harness");
  const inventory = await import("../lib/connected-apps-preload");
  const { createComposioLifecycle } = await import("../../electron/composio-lifecycle.mjs");
  const { applyComposioCustodyDelta, readComposioCustody } = await import("../../electron/managed-composio.mjs");
  const { fluxKeyFingerprint } = await import("../../electron/flux-composio-token.mjs");
  const { runInNewContext } = await import("node:vm");
  const { createRequire } = await import("node:module");
  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  const { createComposioAdmissionHost } = await import("../../electron/composio-admission-port.mjs");
  const child = await import("../../server/composio-lifecycle.ts");
  const dom = new JSDOM("", { url: "http://localhost", pretendToBeVisual: true });
  for (const key of ["window", "document", "HTMLElement", "HTMLDialogElement", "HTMLInputElement", "DOMRect", "getComputedStyle", "Event", "navigator", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
    vi.stubGlobal(key, dom.window[key]);
  }
  const restore = installDOMHarness(), previousConfig = storeStub.config;
  const origin = "https://broker.example.test", minted = "c".repeat(64), previous = "a".repeat(64);
  let document: Record<string, unknown> = { fluxApiKey: "sk-flux-fixture-owner", fluxComposioBrokerToken: previous,
    fluxComposioBrokerTokenKeyFingerprint: fluxKeyFingerprint("sk-flux-fixture-owner"), fluxComposioBrokerTokenExpiresAt: "2099-01-01T00:00:00.000Z" };
  let holds: unknown[] = [], cut = true;
  const deletes: string[] = [], mint = vi.fn();
  let authority: ReturnType<typeof createComposioLifecycle>, host: ReturnType<typeof createComposioAdmissionHost> | undefined;
  const saveCustody: NonNullable<Parameters<typeof createComposioLifecycle>[0]["savePendingRevocations"]> = async (entries, delta) => {
    document.composioPendingRevocations = applyComposioCustodyDelta(document.composioPendingRevocations, entries, delta);
    if (cut) { authority.dispose(); throw new Error("fixture crash after W1"); }
    return readComposioCustody(document.composioPendingRevocations);
  };
  const attach = () => createComposioLifecycle({
    getConfiguration: () => ({ fluxBrokerUrl: origin, prepareLegacy: false }), getCredentials: () => document,
    readDurableCredentials: async () => document, requireDurableCustody: true,
    getPendingRevocations: () => readComposioCustody(document.composioPendingRevocations),
    savePendingCredentialWrite: saveCustody, savePendingRevocations: saveCustody,
    saveCredentials: async next => { document = { ...next, composioPendingRevocations: document.composioPendingRevocations }; return true; },
    store: { load: () => holds as never[], save: rows => { holds = structuredClone(rows); } },
    transport: async (_url, init) => {
      if (init?.method === "DELETE") { deletes.push(new Headers(init.headers).get("authorization")!.slice(7)); return Response.json({}); }
      mint(); return Response.json({ token: minted, expiresAt: "2099-01-01T00:00:00.000Z" });
    },
  });
  authority = attach();
  try {
    await authority.request({ operation: "reconnect", force: true });
    expect(mint).toHaveBeenCalledTimes(1); expect(deletes).toEqual([]);
    cut = false;
    const receipt = readComposioCustody(document.composioPendingRevocations)[0];
    expect(receipt).toMatchObject({ token: minted, previous, replacement: true });
    document.composioPendingRevocations = [{ ...receipt, attempts: 3, exhausted: true }];
    authority = attach(); await authority.request({ operation: "refresh" });
    expect(authority.inspect()).toEqual({ outcome: "failed", reason: "credential_recovery_failed", attempted: false });
    const intents: unknown[] = [];
    host = createComposioAdmissionHost({ authority: () => ({ ...authority, request: intent => {
      intents.push(intent); return authority.request(intent);
    } }), send: message => { child.receiveComposioAdmission(message); } });
    child.connectComposioAuthority({ postMessage: message => { host!.receive(message); } });
    const takeover = vi.fn(() => authority.request({ operation: "reconnect", force: true }));
    const handlers = new Map<string, () => Promise<unknown>>();
    const main = source(join(here, "../../electron/main.mjs"));
    const reconnectHandler = main.match(/ipcMain.handle\("composio:reconnect", async \(\) => \{[\s\S]*?^\}\);/m)![0];
    new Function("ipcMain", "fluxComposioLifecycleEnabled", "composioTokenRejections", reconnectHandler)(
      { handle: (name: string, handler: () => Promise<unknown>) => handlers.set(name, handler) }, () => true, { reconnect: takeover });
    const invoke = vi.fn((channel: string) => handlers.get(channel)!());
    runInNewContext(source(join(here, "../../electron/preload.cjs")), {
      require: () => ({ contextBridge: { exposeInMainWorld: (_name: string, bridge: typeof window.muragebox) => { window.muragebox = bridge; } },
        ipcRenderer: { invoke, sendSync: () => "fixture", on() {}, send() {}, removeListener() {} } }),
      process: { argv: ["--murage-renderer-origin=http://127.0.0.1:1234"], platform: "linux", arch: "x64" },
      location: { origin: "http://127.0.0.1:1234", search: "" }, URL, URLSearchParams, Buffer, setTimeout, clearTimeout, console,
    });
    storeStub.config = { flux: { configured: true }, composio: { configured: true, mode: "managed", broker: "flux" } };
    const retryCalls: unknown[][] = [];
    let retryWork: ReturnType<typeof child.retryComposioRecovery> | undefined;
    storeStub.api.mockImplementation(async (path?: unknown, init?: unknown) => {
      if (path === "/api/connectors/recovery/retry") {
        retryCalls.push([path, init]); retryWork = child.retryComposioRecovery(); return await retryWork as never;
      }
      if (String(path).includes("/connected")) return { configured: true, known: true, services: { calendar: { connected: true } }, admission: authority.inspect() } as never;
      return { configured: true, mode: "managed", cards: [], admission: authority.inspect() } as never;
    });
    inventory.rememberConnectedAppsAdmission(authority.inspect());
    const view = mount(createElement<{ embedded?: boolean }>(PluginsPanel, { embedded: true })); await settle();
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Connected apps recovery could not finish. Try again.");
    const retry = alert?.querySelector("button"); expect(retry?.textContent).toBe("Try again"); expect(retry?.disabled).toBe(false);
    await act(async () => { retry!.click(); await retryWork; }); await settle();
    expect(retryCalls).toEqual([["/api/connectors/recovery/retry", { method: "POST" }]]);
    expect(invoke).not.toHaveBeenCalled();
    expect(takeover).not.toHaveBeenCalled();
    expect(intents).toEqual([{ operation: "reconnect", force: true, retryRecovery: true }]);
    expect(deletes).toEqual([minted]); expect(mint).toHaveBeenCalledTimes(1);
    expect(readComposioCustody(document.composioPendingRevocations)).toEqual([]);
    expect(document.fluxComposioBrokerToken).toBe(previous);
    await authority.request({ operation: "refresh" });
    expect(mint, "an inventory refresh after Retry must not replay a forced mint").toHaveBeenCalledTimes(1);
    expect(deletes).toEqual([minted]);
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(view.container.textContent).not.toMatch(/reconnected successfully/i);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(minted);
    // Takeover remains on its own original IPC.
    expect(typeof window.muragebox?.reconnectConnectedApps).toBe("function");
  } finally {
    restore(); host?.dispose(); child.disconnectComposioAuthority(); child.resetComposioLifecycleForTests(); authority.dispose(); dom.window.close(); vi.unstubAllGlobals(); storeStub.config = previousConfig;
    inventory.rememberConnectedAppsAdmission({ outcome: "completed", reason: "ready" });
    storeStub.api.mockImplementation(async () => { throw new Error("no request may leave the locked panel"); });
  }
});
