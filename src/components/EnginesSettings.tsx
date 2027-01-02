// Engines settings — per-instance CLI path override. One "Set CLI…" button
// per engine reveals a picker: a "detected" dropdown of every binary the
// server found on PATH, plus a manual path input. Saving first probes the
// binary (`<cli> --version`, same PATH a real turn uses); a failed probe
// asks before registering — the classic miss is a path the terminal sees
// but this GUI app can't.
import { useFrameDraft } from "@/lib/settings-drafts";
import { SettingsModelCheck } from "./ModelCatalogCheck";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { Check, ChevronDown, Loader2, TriangleAlert } from "lucide-react";

import { owedSettingsLines } from "@/lib/deletion-notes";
import { claimEngineChange, useEngineChanging } from "@/lib/engine-change";
import { api, useStore, type InstanceInfo, type ShellEnvironment } from "@/state/store";
import { EngineManagement } from "./EngineManagement";
import { ClaudeAccountsSettings } from "./ClaudeAccountsSettings";
import { EngineGroupLabel } from "./EngineGroupLabel";
import { EngineSetup, needsCli, needsSignIn } from "./EngineSetup";
import { currentLocalEngineLogin, engineSignInSurface } from "@/lib/engine-signin-surface";
import { EngineSignInButton, secondaryButton } from "./EngineSignInButton";
import { InstanceProviderMark } from "./ProviderIcons";
import { engineFamilies, engineFamilyHeader } from "@/lib/provider-model-picker-dialog";
import { engineLocalLine, LOCAL_MODELS_TITLE, OPEN_LOCAL_MODELS_EVENT } from "@/lib/local-models-view";
import { localEngineSupport } from "../../shared/local-models";
import { cn } from "@/lib/cn";
import { Card, InAdvanced } from "./SettingsPrimitives";
import { EngineRow } from "./EngineRow";
import { isNetworkOnly, routeState, type RouteFixAction } from "@/lib/route-state";
import { routeConnectionFor, useModelsKeyConnections } from "./use-models-key";
import { creditFromHealth } from "@/lib/flux-credit";
import { useEngineHealthAnswer } from "@/components/today/use-engine-health";
import { DeletionRetry } from "./health/HealthIssues";
import { enterSaves } from "@/lib/composer-enter";

/** What a Cloud home's engine card says when Claude's sign-in is due (the desktop app's Cloud home page signs it in again).
 * Starts with server/cloud-home/copy.ts cloudClaudeSigninRenew (EngineLoginTerminal's CLAUDE_CLOUD_RENEW_COPY; a test compares). */
export const ENGINE_RENEW_COPY = "Renew your Claude sign-in: open Murage on your computer, go to your Cloud home and choose Sign in to Claude.";

interface ProbeResult {
  ok: boolean;
  version?: string;
  message?: string;
  /** a line about this version (OpenClaw below its Ask floor) */
  note?: string;
}

function CustomPicker({ instance, cliDefault, onClose, onSaved }: {
  instance: InstanceInfo;
  cliDefault?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [candidates, setCandidates] = useState<string[] | null>(instance.cliCandidates ?? null);
  // `selected` starts EMPTY, never at instance.cli: a wrapper override
  // ("/ag claude agp") has no matching <option>, and a select whose value
  // points at a missing option renders the placeholder while still holding
  // the ghost value — the form would look empty yet refuse to save.
  const [selected, setSelected] = useState<string>("");
  const [manual, setManual] = useState<string>(
    // the current override rides the manual input unless it is exactly a
    // detected path (then the dropdown preselects it below)
    instance.cli && !(instance.cliCandidates ?? []).includes(instance.cli) ? instance.cli : "",
  );
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchedRef = useRef(false);

  // The describe() snapshot can be stale (CLI installed since last refresh);
  // re-fetch candidates once when the picker mounts so the dropdown is current.
  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    api(`/api/cli-candidates?name=${encodeURIComponent(cliDefault ?? "")}`)
      .then(({ candidates: found }: { candidates: string[] }) => {
        setCandidates(found);
        if (!instance.cli) return;
        // preselect a detected override in the dropdown; a non-detected one
        // (wrapper string, moved binary) rides the manual input instead
        if (found.includes(instance.cli)) setSelected(instance.cli);
        else setManual(instance.cli);
      })
      .catch(() => setCandidates((prev) => prev ?? []));
  }, [cliDefault, instance.cli]);

  const value = manual.trim() || selected;
  const dirty = value !== (instance.cli ?? "");
  useFrameDraft(dirty && Boolean(manual || selected || !instance.cliCandidates?.includes(instance.cli ?? "")));
  const changing = useEngineChanging(instance.instanceId);
  const busy = probing || saving || changing;

  // Editing the path invalidates a previous probe result.
  useEffect(() => {
    setProbe(null);
  }, [value]);

  const persist = () => {
    if (busy || !value || !dirty) return;
    const release = claimEngineChange(instance.instanceId);
    if (!release) return;
    setSaving(true);
    setError(null);
    const committed = value; // freeze: inputs disable during save, but the
    // closure must not see a later keystroke either
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cli: committed })
    }).finally(release)
      // onSaved (refreshInstances) failing must NOT read as "not saved" —
      // the PATCH already returned 200. Close regardless. The store's
      // refreshInstances rejects when GET /api/instances fails (FOLLOW4) and
      // there is no global banner for it: this picker is closing, so the
      // failure is swallowed here and the row keeps its pre-save snapshot
      // until the store re-probes (window focus, or a config frame from a
      // later change; this PATCH broadcasts none). The callers with
      // somewhere to say it do: the Enable toggle below sets its own
      // "Change saved. Refresh the engine list…" line, and
      // ClaudeAccountsSettings' claudeAccountChanger reports
      // claudeAccounts.fleetRefreshError (FOLLOW6, FOLLOW4 verifier).
      .then(() => Promise.resolve(onSaved()).catch(() => {}))
      .then(onClose)
      .catch((e) => setError(e.message))
      .finally(() => setSaving(false));
  };

  const save = () => {
    if (busy || !value || !dirty) return;
    setProbing(true);
    setError(null);
    api("/api/cli-test", {
      method: "POST",
      body: JSON.stringify({ cli: value, driver: instance.driverKind }),
    })
      .then((result: ProbeResult) => {
        setProbe(result);
        // ok → save immediately; failed → hold for explicit confirmation
        if (result.ok) persist();
      })
      .catch((e) => setError(e.message))
      .finally(() => setProbing(false));
  };

  return (
    <div className="mt-2.5 flex flex-col gap-2">
      {candidates !== null && candidates.length > 0 && (
        <div className="relative">
          <select
            value={manual.trim() ? "" : selected}
            onChange={(e) => {
              setSelected(e.target.value);
              setManual("");
            }}
            aria-label={t("ux.lcopyb.engines.foundLabel", { engine: instance.displayName })}
            disabled={busy}
            className="w-full appearance-none rounded-lg border border-hairline/40 bg-inset px-3 py-2 pr-8 font-mono text-[12px] text-ink focus:border-hairline focus:outline-none disabled:opacity-50"
          >
            <option value="">{t("ux.lcopyb.engines.chooseCopy")}</option>
            {candidates.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <ChevronDown size={13} className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-secondary" />
        </div>
      )}
      <input
        type="text"
        value={manual}
        onChange={(e) => setManual(e.target.value)}
        onKeyDown={(e) => {
          if (!enterSaves(e)) return;
          e.preventDefault();
          if (!value || !dirty) return; // nothing to save — same hint the disabled button gives
          save();
        }}
        placeholder={candidates?.length ? t("ux.lcopyb.engines.typeLocation") : t("ux.lcopyb.engines.typeLocationEmpty")}
        aria-label={t("ux.lcopyb.engines.customLocationLabel", { engine: instance.displayName })}
        spellCheck={false}
        disabled={busy}
        className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-secondary focus:border-hairline focus:outline-none disabled:opacity-50"
      />
      {probe && !probe.ok && probe.message && (
        <div role="alert" className="flex gap-1.5 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12px] leading-relaxed text-warning">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>
            Test failed: {probe.message}
            {" "}{t("ux.lcopyb.engines.useAnyway")}
          </span>
        </div>
      )}
      {probe?.ok && probe.version && (
        <div className="text-[12px] text-success">Test passed: {probe.version}</div>
      )}
      {probe?.ok && probe.note && (
        <div role="status" className="text-[12px] text-warning">{probe.note}</div>
      )}
      {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          disabled={busy}
          className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
        >
          Cancel
        </button>
        {probe && !probe.ok ? (
          <>
            <button
              onClick={() => setProbe(null)}
              disabled={busy}
              className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
            >
              {t("ux.lcopyb.engines.changeLocation")}
            </button>
            <button
              onClick={() => persist()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 text-[13px] text-danger hover:bg-raised-hover disabled:opacity-50"
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : "Save anyway"}
            </button>
          </>
        ) : (
          <button
            onClick={save}
            disabled={busy || !value || !dirty}
            className={cn(
              "flex w-[72px] items-center justify-center gap-1.5 rounded-lg py-1.5 text-[13px]",
              "bg-raised text-ink hover:bg-raised-hover",
              "disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} />Save</>}
          </button>
        )}
      </div>
    </div>
  );
}

function EngineAccount({ instance, onSigningIn }: { instance: InstanceInfo; onSigningIn: (open: boolean) => void }) {
  const { instanceId, driverKind, displayName: name } = instance;
  const { refreshInstances } = useStore();
  const desktop = engineSignInSurface(currentLocalEngineLogin(), typeof document === "undefined" ? undefined : document) === "desktop";
  const [shown, setShown] = useState<{ name: string; account: string }>();
  const [key, setKey] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState(false);
  const busy = useEngineChanging(instanceId);
  const command = (action: "account" | "signOut", account?: string) => api("/api/engine-signin-recipe", { method: "POST", body: JSON.stringify({ instanceId, action, account }) });
  useEffect(() => {
    setShown(undefined);
    setKey(false);
    if (!desktop || instance.snapshot.authenticated !== true) return;
    let active = true;
    void command("account").then(result => { if (!active) return; setKey(result.key === true); if (result.name && result.account) setShown(result); }).catch(() => {});
    return () => { active = false; };
  }, [desktop, instanceId, instance.snapshot]);
  const signOut = async () => {
    if (!confirm || confirm !== shown?.account) return;
    const release = claimEngineChange(instanceId);
    if (!release) return;
    try {
      if (!(await command("signOut", confirm)).ok) throw new Error();
      setShown(undefined);
      await refreshInstances();
    } catch { setShown(undefined); setError(true); void refreshInstances().catch(() => {}); }
    finally { release(); setConfirm(undefined); }
  };
  const confirming = shown && confirm === shown.account;
  const keyOnly = ["minimax", "deepseekAgent", "grok", "openai-compat"].includes(driverKind);
  const guidance = keyOnly ? "engines.removeAtSource"
    : driverKind === "copilotAgent" || driverKind === "ompAgent" ? "engines.signOutCommand" : "engines.signOutInApp";
  if (instance.snapshot.authenticated !== true) return instance.install?.signInCommand
    ? <EngineSignInButton secondary className="mt-1" instanceId={instanceId} name={name} command={instance.install.signInCommand} onOpen={() => onSigningIn(true)} onDone={() => onSigningIn(false)} /> : null;
  if (key) return <p data-testid="engine-key-in-use" className="mt-2 text-[12px] text-ink-secondary">{t("engines.noAccount", { name })} {t("engines.removeAtSource")}</p>;
  if (!instance.install?.signInCommand) {
    if (!desktop || ["fuigoAgent", "piAgent", "boxAgent"].includes(driverKind)) return null;
    return <p className="mt-2 text-[12px] text-ink-secondary">{t(guidance, { name })}</p>;
  }
  return <div data-testid="engine-other-account" className="mt-2">
    <p className="break-all text-[12px] text-ink-secondary">{shown ? t("modelSignIn.signedInAs", { email: shown.name }) : t("engines.otherAccount")}</p>
    <div className="mt-1 flex flex-wrap gap-2">
      <EngineSignInButton secondary instanceId={instanceId} name={name} command={instance.install?.signInCommand} onOpen={() => onSigningIn(true)} onDone={() => onSigningIn(false)} />
      {desktop && shown && !confirming && <button type="button" className={secondaryButton} disabled={busy} onClick={() => { setError(false); setConfirm(shown.account); }}>{t("modelSignIn.signOut")}</button>}
    </div>
    {desktop && !shown && <p className="mt-2 text-[12px] text-ink-secondary">{t(guidance, { name })}</p>}
    {confirming && <div className="mt-2 rounded-lg bg-inset p-3 text-[12px] text-ink">
      <p role="status">{t("engines.signOutHere", { name })}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={secondaryButton} disabled={busy} onClick={() => void signOut()}>{t("modelSignIn.signOut")}</button>
        <button type="button" className={secondaryButton} disabled={busy} onClick={() => setConfirm(undefined)}>{t("projects.common.cancel")}</button>
      </div>
    </div>}
    {error && <p role="alert" className="mt-1 text-[12px] text-danger">{t("modelSignIn.signOutFailed")}</p>}
  </div>;
}

export function EngineBlock({ instance, settingControl, commandInAdvanced = false, inRow = false, signInOnCard = false }: { instance: InstanceInfo; /** Another card on the page installs it and signs in to it. */ signInOnCard?: boolean; settingControl?: string; commandInAdvanced?: boolean; /** Inside an account row that already names the engine and says where it stands. */ inRow?: boolean }) {
  const { refreshInstances, dispatch } = useStore();
  // One place, one name (spec UX rule): this link is the same destination the
  // picker's empty Local rail row uses.
  const openLocalModels = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
    setTimeout(() => window.dispatchEvent(new Event(OPEN_LOCAL_MODELS_EVENT)), 0);
  };
  const [switching, setSwitching] = useState(false);
  const changing = useEngineChanging(instance.instanceId);
  const busy = switching || changing;
  const [error, setError] = useState<string | null>(null);
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // Engine-level reading: no selection and no account; a Flux-routed engine reads its credit from the engine-health answer (4.2).
  const route = routeState(null, instance, routeConnectionFor(instance, useModelsKeyConnections([instance])), creditFromHealth(useEngineHealthAnswer()));
  const onFix = (action: RouteFixAction) => {
    if (action === "turnOn") { void setEnabled(); return; }
    if (action === "addCredit") { window.open("https://flux.ferroxlabs.com", "_blank", "noopener,noreferrer"); return; }
    if (action === "addKey") { dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "models-heading" }); return; }
    // Install, repair, sign in and renew: the steps are the setup card right below this row.
    const target = root.current?.querySelector<HTMLElement>("[data-engine-fix-target]");
    if (!target) {
      // No setup card for this engine: the engine command lines (Advanced) are the one place left to point it at its program.
      dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "engine-command-lines-heading" });
      return;
    }
    (target.querySelector<HTMLElement>("button, a[href], input") ?? target).focus();
  };
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  // The sign-in window lives in the card that opened it. That card stays as it was until the window closes, whatever the list says by then.
  const [signingIn, setSigningIn] = useState<InstanceInfo>();
  const card = signingIn ?? instance;
  const onSigningIn = (open: boolean) => setSigningIn(open ? instance : undefined);

  const setEnabled = async () => {
    if (switching) return;
    const release = claimEngineChange(instance.instanceId);
    if (!release) return;
    setSwitching(true); setError(null); setSaved(null); setRefreshNote(null);
    try {
      await api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: "PATCH", body: JSON.stringify({ enabled: instance.enabled === false }),
      }).finally(release);
      setConfirmationOpen(false);
      setSaved(instance.enabled === false ? "Engine enabled." : "Engine disabled.");
      await Promise.resolve(refreshInstances()).catch(() => { setSaved(null); setRefreshNote("Change saved. Refresh the engine list to see its current status."); });
    } catch (error) { setError(error instanceof Error ? error.message : "Could not update engine"); }
    finally { setSwitching(false); }
  };

  /** U22 G20 (upstream #4159): out of every model list until Unhide; the CLI and its sign-in stay. The server refuses it while
   *  something uses the engine, and Fuigo never offers it. */
  const hide = async () => {
    if (switching) return;
    const release = claimEngineChange(instance.instanceId);
    if (!release) return;
    setSwitching(true); setError(null); setSaved(null); setRefreshNote(null);
    try {
      await api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) }).finally(release);
      await Promise.resolve(refreshInstances()).catch(() => { setSaved(null); setRefreshNote("Change saved. Refresh the engine list to see its current status."); });
    } catch (error) { setError(error instanceof Error ? error.message : "Could not update engine"); }
    finally { setSwitching(false); }
  };

  return (
    <div ref={root}>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {!inRow && <><span className={cn("size-1.5 shrink-0 rounded-full", instance.cli ? "bg-accent" : "bg-raised-hover")} />
        <InstanceProviderMark instance={instance} size={14} /></>}
        <EngineRow name={instance.displayName} state={route} onFix={onFix} noFix={signInOnCard && /^(install|repair|signIn)$/.test(route.fix?.action ?? "")} bare={inRow} busy={busy && route.fix?.action === "turnOn"} className="min-w-0 flex-1">
        {/* 1.0.21: no file path on the row, in any mode (the command lines in Advanced show where each engine runs from).
            Hide and Disable sit together at the row's end. */}
        <span className="ml-auto flex shrink-0 items-center gap-3">
        {instance.driverKind !== "fuigoAgent" && (
          <button
            type="button"
            data-hide-engine={instance.instanceId}
            onClick={() => void hide()}
            disabled={busy}
            title={t("engines.hideHint")}
            className="shrink-0 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-50"
          >
            {t("engines.hide")}
          </button>
        )}
        <button
          data-setting-control={settingControl}
          onClick={() => { setConfirmationOpen(value => !value); setSaved(null); }}
          disabled={busy}
          aria-expanded={confirmationOpen}
          className="shrink-0 rounded-lg border border-hairline/40 px-3 py-1 text-[12px] text-ink disabled:opacity-50"
        >
          {instance.enabled === false ? "Enable" : "Disable"}
        </button>
        </span>
        </EngineRow>
      </div>
      {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      {saved && <div role="status" className="mt-1 text-[12px] text-success">{saved}</div>}
      {refreshNote && <div role="alert" data-engine-refresh-note className="mt-1 text-[12px] text-warning">{refreshNote}</div>}
      {/* Cloud home (CLOUD-ENGINES-DESIGN.md r8 R3.1): Claude's long-lived token is due for renewal. The sign-in
          runs from the desktop app, which holds the home's pairing. */}
      {/* A line about the detected version (OpenClaw below its Ask floor), the same one a refused Ask turn shows. */}
      {instance.enabled !== false && instance.snapshot.state === "available" && instance.snapshot.versionNote && (
        <p role="status" className="mt-1 text-[12px] text-warning">{instance.snapshot.versionNote}</p>
      )}
      {/* The person's own Copilot CLI and plan; GitHub's ACP mode is a public preview. */}
      {instance.driverKind === "copilotAgent" && (
        <p className="mt-1 text-[12px] text-ink-secondary">{t("engines.copilot.preview")}</p>
      )}
      {instance.snapshot.renewSignIn === true && (
        <p role="status" data-engine-fix-target tabIndex={-1} className="mt-1 text-[12px] text-ink outline-none">{ENGINE_RENEW_COPY}</p>
      )}
      {/* Spec V4: every engine says where it stands on local models, in one
          line, with the one place to manage them. An engine that cannot use a
          local server at all gets no line rather than a denial. */}
      {engineLocalLine(instance.driverKind) && (
        <p className="mt-1 text-[12px] text-ink-secondary">
          {engineLocalLine(instance.driverKind)}
          {localEngineSupport(instance.driverKind) === "tools" && <>
            {" "}
            <button type="button" onClick={openLocalModels} className="text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">Open {LOCAL_MODELS_TITLE}</button>
          </>}
        </p>
      )}
      {!signInOnCard && card.enabled !== false && card.install && !isNetworkOnly(card) && (needsCli(card) || needsSignIn(card)) && (
        <div data-engine-fix-target tabIndex={-1} className="outline-none"><EngineSetup instance={card} className="mt-2" commandInAdvanced={commandInAdvanced} onSigningIn={onSigningIn} /></div>
      )}
      {/* SU11(a): a signed-in engine on this computer can change account: its own sign-in runs again and replaces the one it holds. */}
      {card.enabled !== false && !isNetworkOnly(card) && card.snapshot.state === "available" && (card.snapshot.authenticated === true || (card.snapshot.authUnverified && card.snapshot.authenticated !== false)) && (
        <EngineAccount key={card.instanceId} instance={card} onSigningIn={onSigningIn} />
      )}
      {instance.enabled !== false && !instance.install && instance.snapshot.renewSignIn !== true && instance.snapshot.reason && (route.state === "signIn" || route.state === "install" || route.state === "repair") && (
        <p role="status" data-engine-fix-target tabIndex={-1} className="mt-1 text-[12px] text-ink outline-none">{instance.snapshot.reason}</p>
      )}
      {instance.enabled !== false && !isNetworkOnly(instance) && !(instance.install?.native && needsCli(instance)) && <EngineManagement instance={instance} />}
      {confirmationOpen && (
        <div className="mt-2 rounded-lg bg-inset p-3 text-[12px] text-ink">
          <p>{t("ux.lcopyb.engines.availabilityNote")}</p>
          <div className="mt-2 flex gap-2">
            <button disabled={busy} onClick={() => void setEnabled()} className="rounded-lg bg-raised px-3 py-2 disabled:opacity-50">
              {switching ? "Saving..." : instance.enabled === false ? "Confirm enable" : "Confirm disable"}
            </button>
            <button disabled={switching} onClick={() => setConfirmationOpen(false)} className="rounded-lg px-3 py-2 text-ink-secondary">Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Engines whose command line the owner can choose; the others render no "Choose location" button. */
const cliConfigurableEngine = (instance: InstanceInfo) => !["grok", "openai-compat", "boxAgent"].includes(instance.driverKind);
function EngineCommandLine({ instance, settingControl }: { instance: InstanceInfo; settingControl?: string }) {
  const { refreshInstances } = useStore();
  const cliConfigurable = cliConfigurableEngine(instance);
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const changing = useEngineChanging(instance.instanceId);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const wasOpenFor = useRef<string | null>(null);
  // Close the picker when this instance's override changes to anything else: a save from this row, another tab, or
  // the 5-min refresh. The picker initialized its fields from the OLD value and never re-syncs.
  useEffect(() => {
    if (wasOpenFor.current !== null && wasOpenFor.current !== instance.cli) setOpen(false);
    wasOpenFor.current = instance.cli ?? null;
  }, [instance.cli]);
  const reset = () => {
    if (switching) return;
    const release = claimEngineChange(instance.instanceId);
    if (!release) return;
    setSwitching(true);
    setError(null);
    setSaved(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "PATCH", body: JSON.stringify({ cli: "" }) }).finally(release)
      // The reset already succeeded once PATCH returns 200. A follow-up list refresh failure should not tell the
      // user the reset itself failed: it says the change is saved and the list needs a refresh.
      .then(() => Promise.resolve(refreshInstances()).catch(() => { setSaved("Change saved. Refresh the engine list to see its current status."); }))
      .catch((e) => setError(e.message))
      .finally(() => setSwitching(false));
  };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <InstanceProviderMark instance={instance} size={14} />
        <span className="min-w-0 max-w-full truncate text-ink" title={instance.displayName}>{instance.displayName}</span>
        {instance.cli ? (
          <span className="truncate font-mono text-[11.5px] text-accent" title={instance.cli}>{instance.cli}</span>
        ) : (
          instance.cliDefault && <span className="truncate text-[11px] text-ink-secondary">{instance.cliDefault} · default</span>
        )}
        <span className="flex-1" />
        {instance.cli && (
          <button
            onClick={reset}
            disabled={switching || changing || open}
            className="shrink-0 text-[11.5px] text-ink-secondary hover:text-ink disabled:opacity-50"
          >
            {switching ? "Resetting…" : "Reset"}
          </button>
        )}
        {cliConfigurable && <button
          data-setting-control={settingControl}
          onClick={() => setOpen((v) => !v)}
          disabled={switching || changing}
          aria-expanded={open}
          className={cn(
            "shrink-0 rounded-lg border border-hairline/40 px-3 py-1 text-[12px]",
            open ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
          )}
        >
          {t("ux.lcopyb.engines.chooseLocation")}
        </button>}
      </div>
      {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      {saved && <div role="status" className="mt-1 text-[12px] text-success">{saved}</div>}
      {open && <CustomPicker instance={instance} cliDefault={instance.cliDefault} onClose={() => setOpen(false)} onSaved={refreshInstances} />}
    </div>
  );
}

/** Engine command lines: the Advanced of Models and engines. */
function EngineCommandLines({ rows }: { rows: InstanceInfo[] }) {
  // The card's mark goes on the first row that renders its control; with none, the landing takes the card.
  const marked = rows.findIndex(cliConfigurableEngine);
  return (
    <div tabIndex={-1} className="outline-none">
      <Card
        title="Engine command lines"
        subtitle={t("ux.lcopyb.engines.commandLinesSubtitle")}
      >
        <div className="flex flex-col gap-4">
          {rows.length === 0 && <div className="text-[13px] text-ink-secondary">{t("ux.lcopyb.engines.noneFound")}</div>}
          {rows.map((instance, index) => <EngineCommandLine key={instance.instanceId} instance={instance} settingControl={index === marked ? "engine-command-lines-heading" : undefined} />)}
        </div>
      </Card>
    </div>
  );
}

/** Rule 74a: the Engines panel's one line when engines do not run with the owner's shell environment read this session. A kept
 *  map says from when and why it could not be re-read; the app's own environment is never handed silently. */
export function shellEnvironmentLine(env: ShellEnvironment | null | undefined, locale?: string): string | null {
  if (!env || env.capture === "session") return null;
  const cause = env.cause ? `: ${env.cause}` : "";
  if (env.capture === "kept") {
    const when = typeof env.capturedAt === "number" && env.capturedAt > 0
      ? new Date(env.capturedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
      : "an earlier session";
    return `Using your shell environment from ${when}; Murage could not re-read it${cause}`;
  }
  return `Murage could not read your shell startup; commands run with the app's own environment${cause}`;
}

/** U22 G20 (upstream #4159): engines someone hid, listed apart and folded, each one click from coming back. */
export function HiddenEngines() {
  const { state, refreshInstances } = useStore();
  const [hidden, setHidden] = useState<Array<{ instanceId: string; displayName: string }>>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [readAttempt, setReadAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    api("/api/instances/hidden")
      .then((result: { instances?: Array<{ instanceId: string; displayName: string }> } | undefined) => { if (alive) { setHidden(Array.isArray(result?.instances) ? result.instances : []); setReadFailed(false); } })
      .catch((e: unknown) => {
        if (!alive) return;
        // Only an older server's missing route (404) means nothing can be hidden. Any other failure says nothing about which
        // engines are hidden, so the list says it could not be read and offers a retry, and the Unhide controls stay reachable.
        if ((e as { status?: unknown } | null)?.status === 404) { setHidden([]); setReadFailed(false); }
        else setReadFailed(true);
      });
    return () => { alive = false; };
  }, [state.instances, readAttempt]);
  const unhide = (instanceId: string) => {
    const release = claimEngineChange(instanceId);
    if (!release) return;
    setBusy(instanceId);
    setError(null);
    setSaved(null);
    api(`/api/instances/${encodeURIComponent(instanceId)}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) }).finally(release)
      .then(() => Promise.resolve(refreshInstances()).catch(() => { setSaved("Change saved. Refresh the engine list to see its current status."); }))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not update engine"))
      .finally(() => setBusy(null));
  };
  return <HiddenEnginesList hidden={hidden} busy={busy} error={error} saved={saved} readFailed={readFailed} onRetry={() => setReadAttempt((n) => n + 1)} onUnhide={unhide} />;
}

/** The list itself (EnginesSettings folds it under Advanced); nothing at all while no engine is hidden and the list was read. */
export function HiddenEnginesList({ hidden, busy, error, saved = null, onUnhide, readFailed = false, onRetry }: {
  hidden: ReadonlyArray<{ instanceId: string; displayName: string }>; busy: string | null; error: string | null; saved?: string | null; onUnhide: (instanceId: string) => void;
  readFailed?: boolean; onRetry?: () => void;
}) {
  if (hidden.length === 0 && !readFailed) return null;
  const unhide = onUnhide;
  return (
    <section data-hidden-engines className="px-1">
      {hidden.length > 0 && <>
        <p data-hidden-engines-title className="text-[13px] font-medium text-ink-secondary">{t("engines.hiddenTitle", { count: String(hidden.length) })}</p>
        <p className="mt-2 text-[12px] text-ink-secondary">{t("engines.hiddenHint")}</p>
      </>}
      <div className="mt-2 flex flex-col gap-1.5">
        {hidden.map((entry) => (
          <div key={entry.instanceId} className="flex items-center justify-between gap-3 rounded-lg border border-hairline/40 bg-inset px-3 py-2">
            <span className="min-w-0 truncate text-[13px] text-ink">{entry.displayName}</span>
            <button type="button" data-unhide-engine={entry.instanceId} disabled={busy !== null} onClick={() => unhide(entry.instanceId)}
              className="shrink-0 text-[12px] font-medium text-accent hover:underline disabled:opacity-50">
              {busy === entry.instanceId ? t("engines.unhiding") : t("engines.unhide")}
            </button>
          </div>
        ))}
      </div>
      {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
      {saved && <div role="status" className="mt-1 text-[12px] text-success">{saved}</div>}
      {readFailed && (
        <div role="alert" data-hidden-engines-read-failed className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-danger">
          <span>{t("engines.hiddenReadFailed")}</span>
          {onRetry && <button type="button" data-hidden-engines-retry onClick={onRetry} className="shrink-0 font-medium text-accent hover:underline">{t("engines.hiddenRetry")}</button>}
        </div>
      )}
    </section>
  );
}

type EngineFamily = { primary: InstanceInfo; members: InstanceInfo[] };
/** Not on this computer: no program found, no path the owner chose, nothing installed to repair or update. Fuigo is
 *  built in and never counts. */
export function engineNotInstalled(instance: InstanceInfo): boolean {
  return instance.driverKind !== "fuigoAgent" && instance.driverKind !== "minimax" && !isNetworkOnly(instance) && instance.snapshot.state !== "available" && instance.snapshot.setupAction !== "repair"
    && !instance.snapshot.authUnverified && !instance.cli && !instance.snapshot.version;
}
/** Fuigo first, then the installed engines in the server's order; a family whose every member is not installed goes to "More engines". */
export function splitEngineFamilies(families: EngineFamily[]): { shown: EngineFamily[]; more: EngineFamily[] } {
  const ordered = [...families.filter(({ primary }) => primary.driverKind === "fuigoAgent"), ...families.filter(({ primary }) => primary.driverKind !== "fuigoAgent")];
  return {
    shown: ordered.filter(({ members }) => !members.every(engineNotInstalled)),
    more: ordered.filter(({ members }) => members.every(engineNotInstalled)),
  };
}

export function EnginesSettings() {
  const { state, refreshInstances } = useStore();
  // every KNOWN-driver instance has cliDefault; unknown-driver shadows have
  // neither unless an override was set. Including them keeps a Reset-able row
  // (and a Set CLI… path) for engines the running build doesn't recognize.
  const rows = state.instances.filter((i) => i.enabled !== undefined || i.cli !== undefined || i.cliDefault !== undefined || i.snapshot.state === "unavailable");
  const shellLine = shellEnvironmentLine(state.shellEnvironment);
  // Engine copies of deleted conversations Murage is still removing: one quiet line each, and Try again now as on Health (H282: packaged
  // macOS pauses Sentinel, so the Health issue may never be raised; a copy that stays is told only by the retry's answer).
  const owedLines = owedSettingsLines(state.owedNote, t);
  // 1.0.21 (Sean's live 1.0.20 walk): Fuigo leads, then every engine that is on this computer; the ones that are not
  // installed wait behind one "More engines" row, closed, so a dozen install commands never fill the first screen.
  const [moreOpen, setMoreOpen] = useState(false);
  const { shown, more } = splitEngineFamilies(engineFamilies(rows));
  const claudeShown = shown.some(({ primary }) => primary.driverKind === "claudeAgent") || (moreOpen && more.some(({ primary }) => primary.driverKind === "claudeAgent"));
  const familyCard = ({ primary, members }: EngineFamily, familyIndex: number, folded: boolean) => <section key={primary.driverKind} className="rounded-xl border border-hairline/40 bg-card p-4">
    {/* The card's own border is the section boundary; the eyebrow is only
        worth its line when it groups more than one connection. For a
        family of one it repeated the row directly beneath it word for
        word — the same doubling the model picker's engine list had
        (engineFamilyHeader, the one rule both surfaces use). */}
    {engineFamilyHeader(primary,members)&&<EngineGroupLabel className="mb-3">{primary.displayName}</EngineGroupLabel>}
    <EngineBlock instance={primary} settingControl={!folded && familyIndex === 0 ? "engines-heading" : undefined} commandInAdvanced={folded}/>
    {members.length>1&&<div className="mt-3 border-t border-hairline/30 pt-2"><p className="text-xs text-ink-secondary">Other accounts and installations · {members.length-1}</p><div className="mt-3 space-y-4">{members.filter(i=>i.instanceId!==primary.instanceId).map(i=><div key={i.instanceId}><EngineBlock instance={i} commandInAdvanced={folded}/>{i.cli&&i.cli===primary.cli&&<p className="mt-1 text-[11px] text-ink-secondary">{t("ux.lcopyb.engines.sameApp")}</p>}</div>)}</div></div>}
    {primary.driverKind === "claudeAgent" && <InAdvanced part="models.claude-accounts"><ClaudeAccountsSettings onChanged={refreshInstances} /></InAdvanced>}
  </section>;

  return (
    <div className="flex flex-col gap-5">
      <SettingsModelCheck />
      <p className="text-[13px] text-ink-secondary">{t("settings.fluxSpendLimits")}</p>
      {shellLine && (
        <div role="status" className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/5 p-3 text-[12px] leading-relaxed text-ink">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <span>{shellLine}</span>
        </div>
      )}
      {(state.shellEnvironment?.sshNotes ?? []).map((note) => (
        <div key={note} role="status" className="flex items-start gap-2 rounded-xl border border-hairline/40 bg-card p-3 text-[12px] leading-relaxed text-ink">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-ink-secondary" aria-hidden="true" />
          <span>{note}</span>
        </div>
      ))}
      {owedLines.map((line) => <p key={line} role="status" className="text-[12px] leading-relaxed text-ink-secondary">{line}</p>)}
      <DeletionRetry />
      {rows.length === 0 && (
        <div className="text-[13px] text-ink-secondary">{t("ux.lcopyb.engines.noneFound")}</div>
      )}
      {shown.map((family, familyIndex) => familyCard(family, familyIndex, false))}
      {more.length > 0 && (
        <button type="button" data-more-engines={more.length} aria-expanded={moreOpen} onClick={() => setMoreOpen(open => !open)}
          className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-hairline/40 bg-card px-4 py-2 text-left text-[13px] text-ink hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          <span><span className="font-medium">More engines</span><span className="ml-2 text-[12px] text-ink-secondary">{more.length} not installed on this computer</span></span>
          <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary transition-transform", moreOpen && "rotate-180")} />
        </button>
      )}
      {moreOpen && more.map((family, familyIndex) => familyCard(family, familyIndex, true))}
      {!claudeShown && <InAdvanced part="models.claude-accounts"><ClaudeAccountsSettings onChanged={refreshInstances} /></InAdvanced>}
      {/* Folded under Advanced: Settings holds no fold of its own outside it (SettingsShell.test.ts). */}
      <InAdvanced part="models.engines-more"><HiddenEngines /></InAdvanced>
      <InAdvanced part="models.command-lines"><EngineCommandLines rows={rows} /></InAdvanced>
    </div>
  );
}
