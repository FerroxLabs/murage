// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bot email settings (BOT-EMAIL-MURAGE-109 2.0, 2.5, 2.6, 3.3, 3.5, 6, 8):
//   - BotEmailAccountCard: Settings > Bot email (desktop): account on/off with the 2.0 confirm, the price line from capabilities (never in
//     the phone apps), and "Removing [address]" rows;
//   - BotEmailSection: the bot's Email section: the state line (section 6), the setup steps (2.5), Retry / Pause / Resume / Remove /
//     Reconnect, the 3.3 policy row, the trusted and Never email lists (3.5) and the Activity list;
//   - BotEmailFluxLine: the section 8 line, shown in Access only when the server says this install had email and lost its Flux key.
// While the status route does not say enabled: true, the card and the section render a stub (SETTINGS-UX-1011 S1): the title and one
// line saying why and how to turn it on; "Checking" while a saved key has no definitive answer yet (EMAIL-CAPS-CACHE-1011: never shown as
// off). Words come from shared/email-copy.ts verbatim; the stub lines from SettingsStub.tsx.
import { useEffect, useMemo, useState } from "react";
import { Mail } from "lucide-react";
import { AdvancedSection, Card, Switch } from "./SettingsPrimitives";
import { SETTINGS_STUB_COPY, SettingsStub, chiefName } from "./SettingsStub";
import { useFrameDraft } from "@/lib/settings-drafts";
import { useBotSettingsNavigation } from "./bot-settings-drafts";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { configAfterFluxKeyChange } from "@/lib/spend-meter";
import { useDesktopSurface } from "@/lib/use-surface";
import { CloudEmailSigninCard } from "./CloudEmailSigninCard";
import { isCloudHome, isCloudOrigin } from "@/lib/cloud-workspace";
import { inNativeShell, storeSafeText } from "@/lib/native-shell";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { botSettingsWord } from "./settings/bot-settings-words";
import { t } from "@/lib/i18n";
import { changeBotMailbox, emailComingSoon, emailOwnerAct, emailSectionActions, readBotMailbox, type BotMailbox, priceLine, readBotEmail, readEmailStatus, removeOtherSetup, setEmailAccount, signInEmailOwner, signInFluxAgain, useEmailStatus, type EmailStatusState } from "@/lib/bot-email";
import { UnsupportedViewError, actionOf, canAct, createHttpEmailKeepRemoveClient, hasRejectedPath, parseView, refusalText, type EmailActionKind, type EmailRow } from "@/lib/email-keep-remove-client";
import { EMAIL_FILTERED_COPY, EMAIL_OWNER_COPY, MAILBOX_SETTINGS_COPY, EMAIL_POLICY_COPY, EMAIL_SETUP_COPY, EMAIL_STATUS_COPY, type EmailBotView, type EmailOwnerAction, type EmailStatusView } from "../../shared/email-copy.ts";

const SETUP_REREAD_MS = 15_000;
const button = "min-h-9 rounded-lg px-3 text-[13px] font-medium disabled:opacity-60";
const message = (error: unknown) => (error instanceof Error && error.message ? error.message : EMAIL_OWNER_COPY.actionFailed);

export function BotEmailFluxLine({ status }: { status: EmailStatusState }) {
  if (status.kind !== "flux-off") return null;
  return <p className="rounded-xl bg-card p-4 text-[13px] text-ink-secondary" data-testid="bot-email-flux-off">{status.line}</p>;
}

/** What a stub says while bot email is not on: still checking, needs a Flux Router account, the saved Flux key stopped working (Flux
 *  answered 401, 1.0.11), or not on for this account yet. */
export type EmailGate = "checking" | "could-not-check" | "needs-account" | "key-refused" | "needs-email-scope" | "not-yet";
/** `fluxReady`: a Flux key is saved and Flux accepts it (a saved key Flux refused is still a missing account); undefined while unknown. */
export function emailGate(status: EmailStatusState, fluxReady: boolean | undefined): EmailGate | null {
  if (status.kind === "on") return null;
  if (status.kind === "loading" || status.kind === "checking") return "checking";
  if (status.kind === "error") return "could-not-check";
  // section 8: the install had email and lost its Flux key
  if (status.kind === "flux-off") return "needs-account";
  // 1.0.11: Flux answered 401 on the saved key (revoked or unknown): sign in again, never a hidden card
  if (status.kind === "flux-refused") return "key-refused";
  // 1.0.11: a valid key without email scope (403 email_scope_required): Sign in with Flux mints the email:owner key. Not a dead key.
  if (status.kind === "flux-sign-in") return "needs-email-scope";
  // a 200 with eligible: false (not rolled out, not funded, full) or an account state: Flux's reason, no sign-in
  if (status.kind === "flux-line") return "not-yet";
  // a 404 with Flux connected is the dark launch; without Flux the account is what is missing
  if (fluxReady === undefined) return "checking";
  return fluxReady ? "not-yet" : "needs-account";
}

/** The stub the Bot email card and the bot's Email section render while email is not on. Never nothing. */
export function BotEmailStub({ status, testId, onStatus }: { status: EmailStatusState; testId: string; onStatus?: (next: EmailStatusState) => void }) {
  const { state, dispatch } = useStore();
  const desktop = useDesktopSurface();
  const navigate = useBotSettingsNavigation();
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const flux = state.config?.flux;
  const fluxReady = state.config == null ? undefined : flux?.configured === true && (flux.keyState === undefined || flux.keyState === "ok");
  const gate = emailGate(status, fluxReady) ?? "checking";
  // SU11(c): a server "checking" answer keeps its own words, in the stub with Check again
  const line = status.kind === "checking" ? status.note ?? EMAIL_STATUS_COPY.checking
    : gate === "checking" ? SETTINGS_STUB_COPY.checking(SETTINGS_STUB_COPY.botEmail)
    : gate === "could-not-check" ? SETTINGS_STUB_COPY.couldNotCheck(SETTINGS_STUB_COPY.botEmail)
      : gate === "not-yet" && status.kind !== "flux-line" ? SETTINGS_STUB_COPY.notYet
        // section 8: the server's own line for an install that had email and lost its Flux key
        : status.kind === "flux-off" || status.kind === "flux-refused" || status.kind === "flux-sign-in" || status.kind === "flux-line" ? storeSafeText(status.line, "")
          : SETTINGS_STUB_COPY.needsAccount(chiefName(state.bots));
  const onComputer = desktop === true && !isCloudOrigin();
  const openModels = { label: SETTINGS_STUB_COPY.openModels, onClick: () => navigate(() => dispatch({ type: "toggleAppSettings", open: true, section: "models" })) };
  // key-refused: the same Sign in with Flux flow as Models & engines, right here; then a fresh capability read on the new key
  const signIn = async () => {
    setBusy(true); setError(null);
    try {
      const refused = await signInFluxAgain(undefined, undefined, connected => {
        // the old key's fingerprint goes with the copy; the server's config replaces it (UX-L2C pull)
        if (state.config) dispatch({ type: "configStatus", config: configAfterFluxKeyChange(state.config, connected.configured) });
        void api("/api/config").then((config: ConfigStatus) => dispatch({ type: "configStatus", config })).catch(() => { /* the next config frame brings it */ });
      });
      if (refused) { setError(refused); return; }
      const next = await readEmailStatus(undefined, true);
      onStatus?.(next);
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  // needs-email-scope: the email:owner sign-in (it mints the email key), then a fresh capability read, which now goes on that key
  const signInEmail = async () => {
    setBusy(true); setError(null);
    try {
      const refused = await signInEmailOwner();
      if (refused) { setError(refused); return; }
      onStatus?.(await readEmailStatus(undefined, true));
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const canSignInEmail = onComputer && !inNativeShell() && fluxDesktopSigninEnabled(state.config) && typeof window !== "undefined" && Boolean(window.muragebox?.emailOwnerSignin);
  const canSignInFlux = onComputer && fluxDesktopSigninEnabled(state.config) && typeof window !== "undefined" && Boolean(window.muragebox?.fluxSignin);
  // Flux Router is set on this computer (Models & engines); a phone or the Cloud window cannot, so there the line's
  // "Ask {Chief}" is the next step
  // key-refused and needs-account both get the real Sign in with Flux row on this computer (the Models & engines flow); Open Models &
  // engines only when the switch is explicitly off or the shell has no sign-in bridge
  // SU11(c): "Checking", "could not check" and "not on for your account yet" each read the status again on a press, never a line with no action
  const recheck = async () => {
    setBusy(true); setError(null);
    try { onStatus?.(await readEmailStatus(undefined, true)); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const checkAgain = { label: busy ? t("botEmail.checkAgain") + "…" : t("botEmail.checkAgain"), onClick: () => { if (!busy) void recheck(); } };
  const signInAction = { label: busy ? EMAIL_SETUP_COPY.fluxSignIn + "…" : EMAIL_SETUP_COPY.fluxSignIn, onClick: () => { if (!busy) void signIn(); } };
  const emailSignInAction = { label: busy ? EMAIL_SETUP_COPY.fluxSignIn + "…" : EMAIL_SETUP_COPY.fluxSignIn, onClick: () => { if (!busy) void signInEmail(); } };
  const action = gate === "key-refused" || gate === "needs-account"
    ? canSignInFlux ? signInAction : onComputer ? openModels : undefined
    : gate === "needs-email-scope" ? canSignInEmail ? emailSignInAction : onComputer ? openModels : undefined
      : gate === "checking" || gate === "could-not-check" || gate === "not-yet" ? checkAgain : undefined;
  if (isCloudHome()) return <CloudEmailSigninCard />;
  return <>
    <SettingsStub title={SETTINGS_STUB_COPY.botEmailTitle} state={gate === "key-refused" || gate === "needs-email-scope" ? "needs-account" : gate} line={line} action={action} testId={testId} />
    {error && <p role="alert" className="mt-2 text-[12px] leading-relaxed text-danger" data-testid={`${testId}-error`}>{error}</p>}
  </>;
}

const ROW_KINDS: readonly EmailActionKind[] = ["keep", "remove", "confirm_inventory", "try_again_now"];
const kindLabel = (kind: EmailActionKind): string => kind === "keep" ? EMAIL_OWNER_COPY.keepAddress : kind === "remove" ? EMAIL_OWNER_COPY.remove : kind === "confirm_inventory" ? t("emailPark.confirmInventory") : t("emailPark.tryAgainNow");
/** The row's line: the server's own words, shown in the app's language when they are exactly one of the shared English lines. */
function rowLine(row: EmailRow): string {
  const text = row.line ?? row.address ?? "";
  const address = row.address ?? EMAIL_OWNER_COPY.parkedUnknownAddress;
  if (row.section === "restore_check") return text === EMAIL_OWNER_COPY.restoreCheckLine ? t("emailPark.restoreCheckLine") : text;
  if (row.section !== "parked" && row.section !== "key_only") return text;
  if (text === EMAIL_OWNER_COPY.parkedOrphanLine(address)) return t("emailPark.orphanLine", { address });
  if (text === EMAIL_OWNER_COPY.keepingLine(address)) return t("emailPark.keepingLine", { address });
  if (text === EMAIL_OWNER_COPY.goneLine(address)) return t("emailPark.goneLine", { address });
  return text;
}

/** The owner's Keep/Remove rows (restore park, contract rounds 1 to 5): parked and key-only addresses, and addresses from another
 *  setup. Everything shown is the server's row: its line verbatim, only the actions it sent, each POSTed to its own validated path with
 *  the token from THIS view. A refusal is the server's line; it is kept per row through the re-read that follows it. */
function OwnerRows({ view, onStatus }: { view: EmailStatusView; onStatus: (next: EmailStatusState) => void }) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  const parsed = useMemo(() => {
    if (!Array.isArray(view.rows)) return null;
    try { return parseView(view).rows; } catch (caught) { if (caught instanceof UnsupportedViewError) return "unsupported" as const; throw caught; }
  }, [view]);
  if (parsed === null) return null;
  if (parsed === "unsupported") return <p role="alert" className="mt-3 text-[12.5px] text-warning" data-testid="bot-email-rows-unsupported">{EMAIL_OWNER_COPY.actionFailed}</p>;
  const parked = parsed.filter(row => row.section === "parked" || row.section === "key_only");
  const others = parsed.filter(row => row.section === "other_setup");
  const checks = parsed.filter(row => row.section === "restore_check");
  const removings = parsed.filter(row => row.section === "removing" && actionOf(row, "try_again_now") !== null);
  const shown = new Set([...parked, ...others, ...checks, ...removings].map(row => row.id));
  const lost = Object.entries(refusals).filter(([id]) => !shown.has(id));
  const run = async (row: EmailRow, kind: EmailActionKind) => {
    if (busyId !== null) return;
    if (kind === "remove" && !window.confirm(EMAIL_OWNER_COPY.otherSetupRemoveConfirm(row.address ?? EMAIL_OWNER_COPY.parkedUnknownAddress))) return;
    setBusyId(row.id);
    setRefusals(have => Object.fromEntries(Object.entries(have).filter(([id]) => id !== row.id)));
    try {
      const answer = await createHttpEmailKeepRemoveClient().act(row, kind);
      if (answer.ok) {
        // the answer is the full home view: it replaces this one, so no token from the old view is ever used again
        if (answer.view && answer.body && typeof answer.body === "object") { onStatus({ kind: "on", view: { ...view, ...(answer.body as EmailStatusView) } }); return; }
      } else {
        const id = answer.rowId ?? row.id;
        setRefusals(have => ({ ...have, [id]: refusalText(answer) }));
      }
      // a refusal, or an answer that was not a home view: read the status again for the current rows and tokens
      onStatus(await readEmailStatus(undefined, true));
    } finally { setBusyId(null); }
  };
  const rowView = (row: EmailRow) => (
    <div key={row.id} className="mt-2" data-testid={`bot-email-row-${row.id}`}>
      <p className="text-[12.5px] text-ink-secondary">{rowLine(row)}</p>
      <div className="mt-1 flex flex-wrap gap-2">
        {ROW_KINDS.map(kind => actionOf(row, kind) && (
          <button key={kind} type="button" className={`${button} ${kind === "keep" || kind === "confirm_inventory" ? "bg-accent text-white" : "bg-control text-ink"}`} disabled={busyId !== null || !canAct(row, kind)} onClick={() => void run(row, kind)}>{kindLabel(kind)}</button>
        ))}
      </div>
      {hasRejectedPath(row) && !refusals[row.id] && <p role="alert" className="mt-1 text-[12.5px] text-warning">{EMAIL_OWNER_COPY.actionFailed}</p>}
      {refusals[row.id] !== undefined && <p role="alert" className="mt-1 text-[12.5px] text-warning" data-testid={`bot-email-refusal-${row.id}`}>{refusals[row.id]}</p>}
    </div>
  );
  return (
    <>
      {parked.length > 0 && (
        <div className="mt-3" data-testid="bot-email-parked">
          <p className="text-[13px] font-medium text-ink">{t("emailPark.title")}</p>
          {parked.map(rowView)}
        </div>
      )}
      {others.length > 0 && (
        <div className="mt-3" data-testid="bot-email-other-setups">
          <p className="text-[13px] font-medium text-ink">{EMAIL_OWNER_COPY.otherSetupsTitle}</p>
          {others.map(rowView)}
        </div>
      )}
      {checks.length > 0 && <div className="mt-3" data-testid="bot-email-restore-check">{checks.map(rowView)}</div>}
      {removings.length > 0 && <div className="mt-3" data-testid="bot-email-removing">{removings.map(rowView)}</div>}
      {lost.map(([id, line]) => <p key={id} role="alert" className="mt-2 text-[12.5px] text-warning" data-testid={`bot-email-refusal-${id}`}>{line}</p>)}
    </>
  );
}

export function BotEmailAccountCard({ status: given }: { status?: EmailStatusState }) {
  const config = useStore().state.config;
  const read = useEmailStatus(true);
  const [status, setStatus] = useState<EmailStatusState>(given ?? read);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!given) setStatus(read); }, [read, given]);
  if (isCloudHome() && (status.kind !== "on" || !status.view.ownerSignedIn)) return <CloudEmailSigninCard />;
  if (status.kind !== "on") return <BotEmailStub status={status} testId="bot-email-account-stub" onStatus={setStatus} />;
  const view = status.view;
  // r4 section 1 (Cloud home, no shell, key store unreadable): no durable store for email keys, so no switch, just the plain line
  if (view.unavailable) return <Card title={EMAIL_OWNER_COPY.sectionTitle}><p className="text-[13px] text-ink-secondary" data-testid="bot-email-unavailable">{view.unavailable.line}</p></Card>;
  const on = view.accountState === "active" || view.accountState === "on";
  const change = async (next: boolean) => {
    if (!next && !window.confirm(EMAIL_SETUP_COPY.accountOffConfirm)) return;
    setBusy(true); setError(null);
    try {
      // 2.4: turning email on is the owner act that obtains the email:owner token (desktop sign-in), before Flux is asked
      if (next && !view.ownerSignedIn) { const refused = await signInEmailOwner(); if (refused) { setError(refused); return; } }
      const answer = await setEmailAccount(next, next ? { acceptTermsVersion: view.termsVersion ?? undefined } : { confirm: true }) as EmailStatusView | { enabled: false };
      setStatus(answer.enabled === true ? { kind: "on", view: answer } : { kind: "off" });
    } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const removeOther = async (inboxId: string, address: string | null) => {
    if (!window.confirm(EMAIL_OWNER_COPY.otherSetupRemoveConfirm(address ?? inboxId))) return;
    setBusy(true); setError(null);
    try { setStatus({ kind: "on", view: await removeOtherSetup(inboxId) }); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const signIn = async () => {
    setBusy(true); setError(null);
    try { const refused = await signInEmailOwner(); if (refused) setError(refused); else setStatus(await readEmailStatus()); } catch (caught) { setError(message(caught)); } finally { setBusy(false); }
  };
  const price = priceLine(view, inNativeShell());
  const canSignIn = !inNativeShell() && fluxDesktopSigninEnabled(config) && typeof window !== "undefined" && Boolean(window.muragebox?.emailOwnerSignin);
  return (
    <Card title={EMAIL_OWNER_COPY.sectionTitle}>
      <div className="flex items-center justify-between gap-3" data-testid="bot-email-account">
        <span className="text-[13px] text-ink">{on ? EMAIL_OWNER_COPY.accountOnLine : EMAIL_OWNER_COPY.accountOffLine}</span>
        <Switch data-setting-control="bot-email-heading" checked={on} disabled={busy} aria-label={on ? EMAIL_OWNER_COPY.accountOffAction : EMAIL_OWNER_COPY.accountOn} onClick={() => void change(!on)} />
      </div>
      {isCloudHome() && <CloudEmailSigninCard connected={view.ownerSignedIn} />}
      {price && <p className="mt-2 text-[12.5px] text-ink-secondary" data-testid="bot-email-price">{price}</p>}
      {view.staleNote && <p className="mt-2 text-[12.5px] text-ink-secondary" data-testid="bot-email-stale">{view.staleNote}</p>}
      {view.ownerKeyLine && <p className="mt-2 text-[12.5px] text-ink-secondary" data-testid="bot-email-owner-key">{view.ownerKeyLine}</p>}
      {storeSafeText(view.reasonLine, null) && <p className="mt-2 text-[12.5px] text-ink-secondary" data-testid="bot-email-reason">{storeSafeText(view.reasonLine, null)}</p>}
      {on && canSignIn && (view.ownerKeyLine || !view.ownerSignedIn) && <button type="button" className={`${button} mt-2 bg-control text-ink`} disabled={busy} onClick={() => void signIn()}>{EMAIL_SETUP_COPY.signInAction}</button>}
      {view.accountSends && <p className="mt-2 text-[12.5px] text-ink-secondary" data-testid="bot-email-account-sends">{EMAIL_OWNER_COPY.accountSentToday(view.accountSends.today, view.accountSends.perDay)}</p>}
      {view.removing.filter(item => !(Array.isArray(view.rows) && view.rows.some(row => row.section === "removing" && row.botId === item.botId))).map(item => <p key={item.botId} className="mt-2 text-[12.5px] text-ink-secondary">{EMAIL_OWNER_COPY.removingLine(item.address ?? "an address")}</p>)}
      {Array.isArray(view.rows) ? <OwnerRows view={view} onStatus={setStatus} /> : (view.otherSetups?.length ? (
        <div className="mt-3" data-testid="bot-email-other-setups">
          <p className="text-[13px] font-medium text-ink">{EMAIL_OWNER_COPY.otherSetupsTitle}</p>
          {view.otherSetups.map(item => (
            <div key={item.inboxId} className="mt-1 flex items-center justify-between gap-3 text-[12.5px] text-ink-secondary">
              <span>{item.address ?? item.inboxId}</span>
              <button type="button" className={button} disabled={busy} onClick={() => void removeOther(item.inboxId, item.address)}>{EMAIL_OWNER_COPY.remove}</button>
            </div>
          ))}
        </div>
      ) : null)}
      {error && <p role="alert" className="mt-2 text-[13px] text-warning">{error}</p>}
    </Card>
  );
}

/** The bot's Email section. `status` is the parent's read; while it is not on, the section body is the stub. */
export function BotEmailSection({ bot, status: given }: { bot: { id: string; name: string; threadId: string }; status: EmailStatusState }) {
  // a sign-in from the stub (key-refused) re-reads the status here, so the section opens without a reload
  const [fresh, setFresh] = useState<EmailStatusState | null>(null);
  useEffect(() => { setFresh(null); }, [given]);
  const status = fresh ?? given;
  const [view, setView] = useState<EmailBotView | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState(""), [displayName, setDisplayName] = useState(bot.name);
  const [note, setNote] = useState(""), [trustDraft, setTrustDraft] = useState(""), [blockDraft, setBlockDraft] = useState("");
  const [setupOpen, setSetupOpen] = useState(false);
  const pending = view && !("mailbox" in view) ? emailSectionActions(view) : [];
  useFrameDraft(Boolean(trustDraft || blockDraft || (pending.includes("resume") && note)
    || (pending.includes("give") && setupOpen && (username || displayName !== bot.name))));
  // H34 (MAIN-RULING :20078 (a)): the inbox switch is the Advanced override under the bot's level, inside this page's one fold, closed by default
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  useEffect(() => {
    if (status.kind !== "on") return;
    let live = true;
    setReadFailed(false);
    void readBotEmail(bot.id).then(next => { if (!live) return; setView(next); setReadFailed(next === null); });
    return () => { live = false; };
  }, [bot.id, status.kind]);
  // a setup the server finishes on its own shows here without reopening the section
  useEffect(() => {
    if (status.kind !== "on" || view?.state !== "provisioning") return;
    let live = true;
    const timer = setTimeout(() => { void readBotEmail(bot.id).then(next => { if (live && next) setView(next); }); }, SETUP_REREAD_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [bot.id, status.kind, view]);
  if (status.kind !== "on") return <BotEmailStub status={status} testId="bot-email-section-stub" onStatus={setFresh} />;
  if (status.view.unavailable) return <div data-testid="bot-email-section"><Card title={EMAIL_OWNER_COPY.sectionTitle}><p className="text-[13px] text-ink-secondary" data-testid="bot-email-unavailable">{status.view.unavailable.line}</p></Card></div>;
  // SU11(c): a failed read of the bot's email reads it again on a press
  const reread = () => { setReadFailed(false); void readBotEmail(bot.id).then(next => { setView(next); setReadFailed(next === null); }); };
  if (!view) return readFailed
    ? <SettingsStub title={SETTINGS_STUB_COPY.botEmailTitle} state="could-not-check" line={SETTINGS_STUB_COPY.couldNotRead(bot.name)} action={{ label: t("botEmail.checkAgain"), onClick: reread }} testId="bot-email-section-stub" />
    : <SettingsStub title={SETTINGS_STUB_COPY.botEmailTitle} state="checking" line={SETTINGS_STUB_COPY.readingBot(bot.name)} testId="bot-email-section-stub" />;
  const act = async (action: EmailOwnerAction, body: Record<string, unknown> = {}) => {
    setBusy(true); setError(null);
    try { setView(await emailOwnerAct(bot.id, bot.threadId, action, body)); return true; } catch (caught) { setError(message(caught)); return false; } finally { setBusy(false); }
  };
  const own = "mailbox" in view;
  const actions = pending;
  const price = priceLine(status.view, inNativeShell());
  return (
    <div className="space-y-4" data-testid="bot-email-section">
      {!own && <Card title={view.address ?? EMAIL_SETUP_COPY.give}>
        {view.chip && <span className="inline-flex items-center gap-1 rounded-full bg-control px-2 py-0.5 text-[12px] text-ink" data-testid="bot-email-chip"><Mail size={12} aria-hidden />{view.chip}</span>}
        {storeSafeText(view.panelLine, null) && <p className="mt-2 text-[13px] text-ink-secondary" data-testid="bot-email-line">{storeSafeText(view.panelLine, null)}</p>}
        {view.held && <p className="mt-2 text-[13px] text-ink-secondary" data-testid="bot-email-held">{t("email.inbox.held")}</p>}
        {view.keyLine && <p className="mt-2 text-[13px] text-ink-secondary" data-testid="bot-email-key">{view.keyLine}</p>}
        {view.importOffer && actions.includes("give") && <p className="mt-2 text-[13px] text-ink" data-testid="bot-email-import-offer">{view.importOffer}</p>}
        {actions.includes("give") && !setupOpen && <button type="button" className={`${button} mt-2 bg-accent text-white`} onClick={() => setSetupOpen(true)}>{EMAIL_SETUP_COPY.give}</button>}
        {actions.includes("give") && setupOpen && (
          <form className="mt-2 space-y-2" onSubmit={event => { event.preventDefault(); void act("setup", { username: username.trim(), displayName: displayName.trim() }); }}>
            {price && <p className="text-[12.5px] text-ink-secondary">{price}</p>}
            <label className="block text-[13px]">{EMAIL_OWNER_COPY.usernameLabel}<input value={username} maxLength={64} onChange={event => setUsername(event.target.value)} className="mt-1 block w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2" /></label>
            <p className="text-[12px] text-ink-secondary">{EMAIL_OWNER_COPY.usernameHint}</p>
            <label className="block text-[13px]">{EMAIL_OWNER_COPY.displayNameLabel}<input value={displayName} maxLength={64} onChange={event => setDisplayName(event.target.value)} className="mt-1 block w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2" /></label>
            <button type="submit" disabled={busy || !username.trim()} className={`${button} bg-accent text-white`}>{EMAIL_SETUP_COPY.give}</button>
          </form>
        )}
        {actions.includes("resume") && (
          <label className="mt-2 block text-[13px]">{EMAIL_OWNER_COPY.resumeNote}<input value={note} maxLength={500} onChange={event => setNote(event.target.value)} className="mt-1 block w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2" /></label>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {actions.includes("keep") && <button type="button" disabled={busy} className={`${button} bg-accent text-white`} onClick={() => void act("keep")}>{EMAIL_OWNER_COPY.keepAddress}</button>}
          {actions.includes("retry") && <button type="button" disabled={busy} className={`${button} bg-accent text-white`} onClick={() => void act("retry")}>{EMAIL_OWNER_COPY.retry}</button>}
          {actions.includes("reconnect") && <button type="button" disabled={busy} className={`${button} bg-accent text-white`} onClick={() => void act("reconnect")}>{EMAIL_SETUP_COPY.reconnect}</button>}
          {actions.includes("pause") && <button type="button" disabled={busy} className={`${button} bg-control text-ink`} onClick={() => { if (window.confirm(EMAIL_SETUP_COPY.pauseConfirm(bot.name))) void act("pause"); }}>{EMAIL_SETUP_COPY.pauseSending}</button>}
          {actions.includes("resume") && <button type="button" disabled={busy || !note.trim()} className={`${button} bg-accent text-white`} onClick={() => void act("resume", { note: note.trim() }).then(ok => { if (ok) setNote(""); })}>{EMAIL_OWNER_COPY.resume}</button>}
          {actions.includes("remove") && <button type="button" disabled={busy} className={`${button} bg-control text-ink`} onClick={() => { if (window.confirm(EMAIL_SETUP_COPY.removeConfirm(view.address ?? "this address", bot.name))) void act("remove", { confirm: true }); }}>{EMAIL_OWNER_COPY.remove}</button>}
        </div>
        {error && <p role="alert" className="mt-2 text-[13px] text-warning">{error}</p>}
      </Card>}
      {view.address && !own && (
        <>
          <EntryList title={EMAIL_POLICY_COPY.trustedTitle(bot.name)} hint={EMAIL_POLICY_COPY.domainAllowNotAvailable(bot.name)} entries={view.trusted} draft={trustDraft} setDraft={setTrustDraft} busy={busy}
            add={() => void act("trust_add", { entry: trustDraft.trim() }).then(ok => { if (ok) setTrustDraft(""); })} remove={entry => void act("trust_remove", { entry })} testId="bot-email-trusted" />
          <EntryList title={EMAIL_POLICY_COPY.neverEmail} hint={EMAIL_OWNER_COPY.neverEmailHint} entries={view.blocked} draft={blockDraft} setDraft={setBlockDraft} busy={busy}
            add={() => void act("block_add", { entry: blockDraft.trim() }).then(ok => { if (ok) setBlockDraft(""); })} remove={entry => void act("block_remove", { entry })} testId="bot-email-blocked" />
        </>
      )}
      <Card title={EMAIL_OWNER_COPY.activityTitle}>
        {view.activity.length ? (
          <ul className="space-y-1 text-[13px]" data-testid="bot-email-activity">{view.activity.map(item => <li key={item.ref} className="flex justify-between gap-3"><span className="text-ink">{item.line}</span><span className="shrink-0 text-ink-secondary">{item.ref}</span></li>)}</ul>
        ) : <p className="text-[13px] text-ink-secondary">{EMAIL_OWNER_COPY.activityEmpty}</p>}
      </Card>
      {view.filtered?.length ? (
        <Card title={EMAIL_FILTERED_COPY.title}>
          <p className="mb-2 text-[13px] text-ink-secondary">{EMAIL_FILTERED_COPY.hint(bot.name)}</p>
          <ul className="space-y-1 text-[13px]" data-testid="bot-email-filtered">{view.filtered.map(item => <li key={item.id} className="flex justify-between gap-3"><span className="text-ink">{item.from}</span><span className="shrink-0 text-ink-secondary">{EMAIL_FILTERED_COPY.reasons[item.reason]}</span></li>)}</ul>
        </Card>
      ) : null}
      {view.address && !own && (
        <AdvancedSection section="bots" summary={EMAIL_POLICY_COPY.title(bot.name)} open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <Card title={EMAIL_POLICY_COPY.title(bot.name)} subtitle={EMAIL_POLICY_COPY.always}>
            <p className="mb-2 text-[13px] text-ink-secondary" data-testid="bot-email-level-first">{EMAIL_POLICY_COPY.levelFirst}</p>
            <div role="radiogroup" aria-label={EMAIL_POLICY_COPY.title(bot.name)} className="space-y-2">
              {(["ask", "auto"] as const).map(policy => (
                <label key={policy} className="flex items-start gap-2 text-[13px]">
                  <input type="radio" name={`email-policy-${bot.id}`} checked={view.policy === policy} disabled={busy} onChange={() => void act("policy", { policy })} className="mt-1" />
                  <span><span className="font-medium text-ink">{EMAIL_POLICY_COPY[policy].label}</span><span className="block text-ink-secondary">{EMAIL_POLICY_COPY[policy].detail(bot.name)}</span></span>
                </label>
              ))}
            </div>
          </Card>
        </AdvancedSection>
      )}
    </div>
  );
}

function EntryList({ title, hint, entries, draft, setDraft, busy, add, remove, testId }: {
  title: string; hint: string; entries: EmailBotView["trusted"]; draft: string; setDraft: (value: string) => void; busy: boolean; add: () => void; remove: (entry: string) => void; testId: string;
}) {
  return (
    <Card title={title} subtitle={hint}>
      <ul className="space-y-1 text-[13px]" data-testid={testId}>
        {entries.map(item => (
          <li key={item.entry} className="flex items-center justify-between gap-3">
            <span className="min-w-0 truncate text-ink">{item.entry} <span className="text-ink-secondary">({item.sourceLabel})</span></span>
            <button type="button" disabled={busy} onClick={() => remove(item.entry)} className="text-[12.5px] text-accent">{EMAIL_OWNER_COPY.remove}</button>
          </li>
        ))}
      </ul>
      <form className="mt-2 flex gap-2" onSubmit={event => { event.preventDefault(); if (draft.trim()) add(); }}>
        <input value={draft} maxLength={254} onChange={event => setDraft(event.target.value)} aria-label={title} className="min-w-0 flex-1 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px]" />
        <button type="submit" disabled={busy || !draft.trim()} className={`${button} bg-control text-ink`}>Add</button>
      </form>
    </Card>
  );
}

type Endpoint = { host: string; port: string; security: "tls" | "starttls" };
const mailboxError = (error: unknown) => MAILBOX_SETTINGS_COPY.failures[String((error as { body?: { code?: unknown } })?.body?.code)] ?? message(error);
const field = "mt-1 block w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2";

/** H41: connect the owner's own mailbox (server, port, TLS, password), with Flux on or off. Writes only on the computer. */
export function BotMailboxCard({ bot }: { bot: { id: string; name: string } }) {
  const desktop = useDesktopSurface() === true && !isCloudOrigin();
  const [box, setBox] = useState<BotMailbox | null | undefined>(undefined);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState(""), [username, setUsername] = useState(""), [password, setPassword] = useState("");
  const [imap, setImap] = useState<Endpoint>({ host: "", port: "993", security: "tls" });
  const [smtp, setSmtp] = useState<Endpoint>({ host: "", port: "465", security: "tls" });
  const [read, setRead] = useState(true);
  useFrameDraft(Boolean(password || (box === null && (address || username || imap.host || smtp.host || imap.port !== "993" || smtp.port !== "465"))));
  useEffect(() => {
    let live = true;
    void readBotMailbox(bot.id).then(next => { if (live) setBox(next); }, () => { if (live) setBox(undefined); });
    return () => { live = false; };
  }, [bot.id]);
  if (box === undefined) return null;
  const run = async (action: "connect" | "password" | "read" | "disconnect", body: Record<string, unknown>) => {
    setBusy(true); setError(null);
    try { setBox(await changeBotMailbox(bot.id, action, body)); setPassword(""); } catch (caught) { setError(mailboxError(caught)); } finally { setBusy(false); }
  };
  const server = (title: string, value: Endpoint, set: (next: Endpoint) => void, name: string) => (
    <fieldset className="space-y-1" data-testid={`bot-mailbox-${name}`}>
      <legend className="text-[13px] font-medium">{title}</legend>
      <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.host}<input value={value.host} maxLength={253} onChange={event => set({ ...value, host: event.target.value })} className={field} /></label>
      <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.port}<input value={value.port} inputMode="numeric" maxLength={5} onChange={event => set({ ...value, port: event.target.value })} className={field} /></label>
      <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.security}<select value={value.security} onChange={event => set({ ...value, security: event.target.value as Endpoint["security"] })} className={field}>
        <option value="tls">{MAILBOX_SETTINGS_COPY.tls}</option><option value="starttls">{MAILBOX_SETTINGS_COPY.starttls}</option>
      </select></label>
    </fieldset>
  );
  const endpoint = (value: Endpoint) => ({ host: value.host.trim(), port: Number(value.port), security: value.security });
  const passwordInput = <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.password}<input type="password" autoComplete="off" value={password} onChange={event => setPassword(event.target.value)} className={field} /></label>;
  return (
    <Card title={MAILBOX_SETTINGS_COPY.title} subtitle={MAILBOX_SETTINGS_COPY.hint(bot.name)}>
      <div data-testid="bot-mailbox">
        {box ? (
          <div className="space-y-2">
            <p className="text-[13px] text-ink" data-testid="bot-mailbox-state">{box.state === "needs_password" ? MAILBOX_SETTINGS_COPY.needsPassword
              : box.state === "unreachable" ? MAILBOX_SETTINGS_COPY.unreachable : MAILBOX_SETTINGS_COPY.connected(box.address)}</p>
            {desktop && <>
              <label className="flex items-center justify-between gap-3 text-[13px]">{MAILBOX_SETTINGS_COPY.read(bot.name)}<Switch checked={box.read} disabled={busy} aria-label={MAILBOX_SETTINGS_COPY.read(bot.name)} onClick={() => void run("read", { inboxId: box.inboxId, read: !box.read })} /></label>
              {box.state === "needs_password" && <form className="space-y-2" onSubmit={event => { event.preventDefault(); void run("password", { inboxId: box.inboxId, password }); }}>
                {passwordInput}
                <button type="submit" disabled={busy || !password} className={`${button} bg-accent text-white`}>{MAILBOX_SETTINGS_COPY.savePassword}</button>
              </form>}
              <button type="button" disabled={busy} className={`${button} bg-control text-ink`} onClick={() => { if (window.confirm(MAILBOX_SETTINGS_COPY.disconnectConfirm(box.address, bot.name))) void run("disconnect", { inboxId: box.inboxId }); }}>{MAILBOX_SETTINGS_COPY.disconnect}</button>
            </>}
          </div>
        ) : !desktop ? <p className="text-[13px] text-ink-secondary">{MAILBOX_SETTINGS_COPY.computerOnly}</p> : (
          <form className="space-y-2" onSubmit={event => { event.preventDefault(); void run("connect", {
            address: address.trim(), ...(username.trim() ? { username: username.trim() } : {}), password, read, imap: endpoint(imap), smtp: endpoint(smtp) }); }}>
            <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.address}<input type="email" value={address} maxLength={254} onChange={event => setAddress(event.target.value)} className={field} /></label>
            <label className="block text-[13px]">{MAILBOX_SETTINGS_COPY.username}<input value={username} maxLength={320} onChange={event => setUsername(event.target.value)} className={field} /></label>
            <p className="text-[13px] text-ink-secondary">{t("botEmail.outlook")} {t("botEmail.outlookAdmin")}</p>
            {passwordInput}
            {server(MAILBOX_SETTINGS_COPY.incoming, imap, setImap, "imap")}
            {server(MAILBOX_SETTINGS_COPY.outgoing, smtp, setSmtp, "smtp")}
            <label className="flex items-center justify-between gap-3 text-[13px]">{MAILBOX_SETTINGS_COPY.read(bot.name)}<Switch checked={read} disabled={busy} aria-label={MAILBOX_SETTINGS_COPY.read(bot.name)} onClick={() => setRead(!read)} /></label>
            <button type="submit" disabled={busy || !address.trim() || !password || !imap.host.trim() || !smtp.host.trim()} className={`${button} bg-accent text-white`}>{MAILBOX_SETTINGS_COPY.connect}</button>
          </form>
        )}
        {error && <p role="alert" className="mt-2 text-[13px] text-warning">{error}</p>}
      </div>
    </Card>
  );
}

/** The bot settings `email` section body: reads the status when it mounts; the stub while off. */
export function BotEmailSectionHost({ bot }: { bot: { id: string; name: string; threadId: string } }) {
  const status = useEmailStatus();
  return <div className="space-y-4">
    {emailComingSoon(status)
      ? <Card title={EMAIL_OWNER_COPY.sectionTitle}><p className="text-sm text-ink-secondary">{botSettingsWord("soon")}</p></Card>
      : <BotEmailSection bot={bot} status={status} />}
    <BotMailboxCard bot={bot} />
  </div>;
}

/** The Access section's section 8 line. */
export function BotEmailAccessLine() {
  return <BotEmailFluxLine status={useEmailStatus()} />;
}
