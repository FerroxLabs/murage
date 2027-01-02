import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, useStoreActionsIfAny } from "@/state/store";
import { endPairingNote } from "@/lib/telegram-end-pairing";
import { shouldPollTelegramStatus, telegramAutoPairPlan, telegramHealthLabel, telegramStatusFrom, type TelegramStatus } from "@/lib/telegram-status";
import { copyTextOrThrow } from "@/lib/copy-text";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { cloudSaveFailure } from "@/lib/channel-credentials";
import type { SettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { HowThisWorks, InAdvanced, SetupArea } from "./SettingsPrimitives";
import type { ChannelReading } from "./settings/pages/ChannelsPage";

interface PairCode { code: string; expiresAt: number; username?: string; botIdentityId: string }

/** Where the token is kept, in words: this computer, or in the paired Cloud window the Cloud home (MAIN-RULING 16:32Z: only
 *  "this computer" -> "your Cloud home"). */
function tokenStorageLine(configured: boolean, cloud: boolean): string {
  if (cloud) return configured ? "Your token is saved securely on your Cloud home. You do not need to enter it again." : "Your token will be stored encrypted on your Cloud home and will not be shown again here.";
  return configured ? "Your token is saved securely on this computer. You do not need to enter it again." : "Your token will be stored encrypted on this computer and will not be shown again here.";
}

const setupFailed = "Telegram setup could not be completed. Check the token and connection, then refresh or try again.";
const refreshFailed = "Could not refresh Telegram status. The last confirmed status is still shown.";

/** A failed token write in the paired Cloud window, in the fixed Cloud sentences (MAIN-RULING 18:15Z): the owner cancelling the
 *  confirmation says nothing changed, a lost answer is unconfirmed (never replayed). The Cloud "rejected" sentence speaks of
 *  "tokens", so a refusal keeps the card's own sentence (MAIN-PENDING: a one-token Cloud sentence). */
class TelegramCloudFailure extends Error {
  constructor(readonly note: { alert: boolean; text: string }) { super(note.text); this.name = "TelegramCloudFailure"; }
}
function cloudTokenFailure(error: unknown): TelegramCloudFailure {
  const failure = cloudSaveFailure(error);
  return new TelegramCloudFailure(failure.kind === "rejected" ? { alert: true, text: setupFailed } : { alert: failure.kind !== "cancelled", text: failure.message });
}
async function cloudTokenWrite(botToken: string) {
  try { await api("/api/config", { method: "PUT", body: JSON.stringify({ telegram: { botToken } }) }, 1); }
  catch (error) { throw cloudTokenFailure(error); }
}
type FailureNote = { alert: boolean; text: string };

interface TokenDraft { token: string; saving: boolean; failed: FailureNote | null; pair: PairCode | null }

function createTokenDraft() {
  let value: TokenDraft = { token: "", saving: false, failed: null, pair: null };
  const listeners = new Set<() => void>();
  const update = (next: Partial<TokenDraft>) => {
    value = { ...value, ...next };
    for (const listener of listeners) listener();
  };
  return {
    read: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update,
    write: (token: string, saving = false) => update({ token, saving, failed: null }),
  };
}

// Keep the credential draft, a failed save and the pairing code in memory for this Settings store's lifetime,
// so a save that ends after Settings left and came back shows its outcome on the page now open.
const settingsDrafts = new WeakMap<object, ReturnType<typeof createTokenDraft>>();

/** SIMPLE-COPY 1 and 9 B6: the sentences Simple moves off the card, word for word, as a pure component so every branch
 *  can be rendered on its own. (a) to (d) always; (e) once paired; (f) while a rejected token can be replaced. */
export function TelegramHowThisWorks({ configured, paired, replaceable, cloud = false }: { configured: boolean; paired: boolean; replaceable: boolean; cloud?: boolean }) {
  return <>
    <p>Message your Chief of Staff from Telegram. Messages share the Chief's current conversation. Keep Murage running to receive messages. Your completed pairing reconnects automatically after Murage restarts.</p>
    <p>Open <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-accent underline">BotFather</a> in Telegram, send <code>/newbot</code> and follow the prompts. Copy the bot token it gives you.</p>
    <p>{tokenStorageLine(configured, cloud)}</p>
    <p>Create a code, then send the command below to your new bot in a private Telegram chat.</p>
    {paired && <p>Connected. Send your bot a message in Telegram to talk to your Chief. Use owner-only buttons to allow once or deny pending actions. Other reviews stay in Murage.</p>}
    {replaceable && <p>Paste a new token for the same bot from BotFather. Your pairing and owner link are kept. A token for a different bot is refused.</p>}
  </>;
}

export function TelegramSettings({ mode, onReading }: { mode?: SettingsMode; onReading?: (reading: ChannelReading) => void } = {}) {
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  // The paired Cloud window: the token goes to the Cloud home (PUT /api/config through the pinned proxy, which asks the owner and
  // retries it once), never this computer's credential bridge, and with one try so a busy answer never asks the owner again.
  const cloud = isCloudOrigin();
  const piped = mode !== undefined;
  const storeActions = useStoreActionsIfAny();
  const owner = piped ? storeActions?.dispatch : undefined;
  const draft = useMemo(() => {
    const current = owner && settingsDrafts.get(owner);
    if (current) return current;
    const created = createTokenDraft();
    if (owner) settingsDrafts.set(owner, created);
    return created;
  }, [owner]);
  const { token, saving, failed, pair } = useSyncExternalStore(draft.subscribe, draft.read, draft.read);
  const setPair = (next: PairCode | null) => draft.update({ pair: next });
  const [localBusy, setBusy] = useState<string | null>(null);
  const busy = localBusy ?? (saving ? "save" : null);
  const [error, setError] = useState<FailureNote | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const gate = useRef(false);
  const actionVersion = useRef(0);
  const refreshAfterSave = useRef(saving);
  const revokedUnread = useRef(false);
  const applyStatus = (next: TelegramStatus, version: number) => {
    if (version !== actionVersion.current) return false;
    revokedUnread.current = false;
    setStatus(next); if (next.paired) setPair(null); setRefreshError(null);
    return true;
  };
  const refresh = async (version: number) => {
    try {
      const next = telegramStatusFrom(await api("/api/telegram/status"));
      applyStatus(next, version);
      return next;
    } catch (error) {
      if (version === actionVersion.current) setRefreshError(refreshFailed);
      throw error;
    }
  };
  const refreshAfterRevoke = (version: number) => refresh(version).catch(() => null);
  const run = async (action: string, work: (version: number) => Promise<unknown>) => {
    if (gate.current) return; gate.current = true; const version = ++actionVersion.current; setBusy(action); setError(null); setNotice(null);
    if (action !== "load") draft.update({ failed: null });
    try { await work(version); } catch (failure) { if (version === actionVersion.current) setError(failure instanceof TelegramCloudFailure ? failure.note : { alert: true, text: setupFailed }); }
    finally { gate.current = false; setBusy(null); }
  };
  useEffect(() => { void run("load", refresh); }, []);
  useEffect(() => {
    if (saving && localBusy !== "save") refreshAfterSave.current = true;
    if (saving || localBusy || !refreshAfterSave.current) return;
    refreshAfterSave.current = false;
    void run("load", refresh);
  }, [saving, localBusy]);
  const expiresAt = pair?.expiresAt ?? status?.pairingExpiresAt;
  const expired = !status?.paired && Boolean(status?.pairingExpired || (expiresAt && expiresAt <= now));
  const waiting = Boolean(status && !["retry", "blocked", "pair-required"].includes(status.resumeState ?? "") && !status.paired && !expired && (pair || status.pending || status.enabled || status.connecting));
  const attention = Boolean(status && status.uncertain + (status.rejected ?? 0) > 0);
  useEffect(() => {
    if (refreshError) onReading?.({ connected: null, manage: Boolean(status?.configured), attention });
    else if (status) onReading?.({ connected: status.paired && status.enabled && !status.error && !["retry", "blocked", "verifying"].includes(status.resumeState ?? ""),
      manage: status.configured, detail: telegramHealthLabel(status, expired, waiting), attention });
  }, [status, expired, waiting, refreshError, attention, onReading]);
  useEffect(() => {
    if (!shouldPollTelegramStatus(status)) return;
    let active = true;
    let inFlight = false;
    const interval = window.setInterval(async () => {
      setNow(Date.now());
      if (inFlight || gate.current) return;
      inFlight = true;
      const version = actionVersion.current;
      try {
        const next = telegramStatusFrom(await api("/api/telegram/status"));
        if (active) applyStatus(next, version);
      } catch {
        if (active && version === actionVersion.current) setRefreshError(refreshFailed);
      } finally { inFlight = false; }
    }, 2000);
    return () => { active = false; window.clearInterval(interval); };
  }, [status]);
  const linked = status?.requiresRevoke || status?.paired || status?.pending || status?.enabled || status?.connecting;
  // B17: Telegram rejected the saved token; a token for the SAME bot may replace it without revoking.
  const replaceable = Boolean(status?.canReplaceToken);
  const tokenLocked = Boolean(linked) && !replaceable;
  // Ten jobs (job 7): when the first status says nothing is set up, the cursor waits in the token field, so pasting
  // the token is the owner's first move. Decided once, on the first status only, and never when the owner has
  // already put the cursor in another text field.
  const tokenInput = useRef<HTMLInputElement>(null);
  const tokenFocused = useRef(false);
  useEffect(() => {
    if (tokenFocused.current || !status || busy) return;
    tokenFocused.current = true;
    if (status.configured || linked) return;
    // Opening this screen leaves focus on the button that was pressed, so only another text field counts as the owner's choice.
    const active = document.activeElement;
    // A tab the owner moved to by keyboard keeps focus: the Apps page shows this screen as its Messaging tab.
    if (active?.closest('[role="tab"]')) return;
    // A delayed status must leave a deep link or a keyboard choice on its setting.
    if (active?.closest("[data-settings-page-body]")) return;
    if (active && active !== tokenInput.current && active.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
    tokenInput.current?.focus();
  }, [status, busy, linked]);
  const save = () => run("save", async version => {
    if (tokenLocked) throw new Error("Revoke first");
    const { token, saving } = draft.read();
    if (saving || !token.trim()) return;
    // The Cloud window clears the field as its one request goes, as the Slack and Discord cards do (saveCloudCredentials): a
    // failed or unconfirmed write never leaves the token on the page.
    draft.write(cloud ? "" : token, true);
    let submitted = false, saveFailed: FailureNote | null = null;
    try {
      if (cloud) await cloudTokenWrite(token.trim());
      else if (window.muragebox?.setCredential) await window.muragebox.setCredential("telegramBotToken", token.trim());
      else await api("/api/config", { method: "PUT", body: JSON.stringify({ telegram: { botToken: token.trim() } }) });
      submitted = true;
      draft.write("", true);
      const saved = await refresh(version);
      if (version !== actionVersion.current) return;
      if (replaceable) { setNotice("Token replaced. Reconnecting with your saved pairing."); return; }
      // The first save goes straight to the next pairing code, revoking an expired code first. Not in the Cloud window: the home asks
      // the owner to confirm each pairing and revoke call too, so one Save would ask two or three times (Opus 1216 M8). There the owner
      // presses Pair with Chief, one confirm per press.
      const plan = telegramAutoPairPlan(saved, Date.now());
      if (plan.pair && !cloud) await pairWork(version, plan.revokeFirst);
      else setNotice("Token saved. Pairing has not started.");
    } catch (error) {
      saveFailed = error instanceof TelegramCloudFailure ? error.note : { alert: true, text: setupFailed };
      if (!submitted && replaceable) await refresh(version).catch(() => {});
      throw error;
    } finally { draft.update({ token: submitted || cloud ? "" : token, saving: false, failed: saveFailed }); }
  });
  // SU09: the saved token can be removed, not only replaced (an empty value deletes it). Revoke first while connected.
  const clearToken = () => run("clear", async version => {
    if (linked) throw new Error("Revoke first");
    if (cloud) await cloudTokenWrite("");
    else if (window.muragebox?.setCredential) await window.muragebox.setCredential("telegramBotToken", "");
    else await api("/api/config", { method: "PUT", body: JSON.stringify({ telegram: { botToken: "" } }) });
    await refresh(version);
    if (version === actionVersion.current) setNotice("Saved token cleared.");
  });
  const revokePairing = async (version: number) => {
    await api("/api/telegram/revoke", { method: "POST", body: "{}" }, cloud ? 1 : undefined);
    if (version !== actionVersion.current) return;
    revokedUnread.current = cloud;
    setPair(null);
  };
  const pairWork = async (version: number, revokeFirst: boolean) => {
    if (revokeFirst) {
      await revokePairing(version);
      // Cloud confirms each write separately.
      if (cloud) { await refreshAfterRevoke(version); return; }
    }
    const result = await api("/api/telegram/pair", { method: "POST", body: "{}" }, cloud ? 1 : undefined);
    if (typeof result.code !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(result.code) || !Number.isFinite(result.expiresAt)) throw new Error("Invalid pairing response");
    if (version !== actionVersion.current) return;
    setNow(Date.now()); setPair(result); await refresh(version);
  };
  const startPair = () => run("pair", async version => {
    if (!revokedUnread.current) return pairWork(version, expired);
    const next = await refreshAfterRevoke(version);
    if (!next || version !== actionVersion.current) return;
    const plan = telegramAutoPairPlan(next, Date.now());
    if (plan.pair && !plan.revokeFirst) await pairWork(version, false);
  });
  const revoke = () => run("revoke", async version => {
    if (revokedUnread.current) { await refreshAfterRevoke(version); return; }
    await revokePairing(version);
    if (version !== actionVersion.current) return;
    if (cloud) await refreshAfterRevoke(version);
    else await refresh(version);
    if (version === actionVersion.current) setNotice("Telegram connection revoked.");
  });
  const username = pair?.username && /^[A-Za-z0-9_]{5,32}$/.test(pair.username) ? pair.username : null;
  // SIMPLE-COPY: no `mode` prop renders today's card exactly (standalone mounts, first-run). The Settings pages pass `mode`.
  const simple = mode === "simple";
  const botFather = <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-accent underline">BotFather</a>;
  const tokenField = <label className="mt-3 block text-[12px] text-ink-secondary">Bot token
    <input ref={tokenInput} data-setting-control={status || error ? "telegram-settings-title" : undefined} type="password" autoComplete="off" placeholder={status?.configured ? "Token saved" : "Paste your bot token"} value={token} disabled={Boolean(busy) || tokenLocked} onChange={event => draft.write(event.target.value)}
      className="mt-1 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink disabled:opacity-50" />
  </label>;
  const refreshButton = <button type="button" data-channel-recovery={attention && !status?.canResume || undefined} disabled={Boolean(busy)} onClick={() => void run("refresh", refresh)} className="rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink disabled:opacity-50">Refresh status</button>;
  const saveButton = <button type="button" disabled={Boolean(busy) || tokenLocked || !status || !token.trim()} onClick={() => void save()} className="rounded-lg bg-control px-3 py-2 text-[12px] text-ink disabled:opacity-50">{busy === "save" ? "Saving…" : replaceable ? "Replace token" : "Save token"}</button>;
  const clearButton = status?.configured && !linked && <button type="button" data-testid="telegram-clear-token" disabled={Boolean(busy)} onClick={() => void clearToken()} className="rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-danger disabled:opacity-50">{busy === "clear" ? "Clearing…" : "Clear saved token"}</button>;
  const cancelDraft = piped && token && <button type="button" disabled={Boolean(busy)} onClick={() => draft.write("")} className="rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink disabled:opacity-50">Cancel draft</button>;
  const lockedLine = tokenLocked && <p className="mt-1 text-[12px] text-ink-secondary">Revoke the connection before changing its token.</p>;
  const replaceLine = replaceable && <p className="mt-1 text-[12px] text-ink-secondary">{piped ? "Paste a new token for the same bot. Your pairing is kept." : "Paste a new token for the same bot from BotFather. Your pairing and owner link are kept. A token for a different bot is refused."}</p>;
  const pairButtons = <><div className="mt-3 flex flex-wrap gap-2">
    <button type="button" disabled={Boolean(busy) || !status?.configured || (Boolean(linked) && !expired)} onClick={() => void startPair()} className="rounded-lg bg-accent px-3 py-2 text-[12px] text-accent-ink disabled:opacity-50">{busy === "pair" ? "Pairing…" : expired ? "Create new pairing code" : "Pair with Chief"}</button>
    {refreshButton}
    <button type="button" disabled={Boolean(busy) || (!linked && !pair)} onClick={() => void revoke()} className="rounded-lg px-3 py-2 text-[12px] text-danger disabled:opacity-50">Revoke</button>
  </div>
    {linked && <p className="mt-2 text-[12px] text-ink-secondary">{endPairingNote(status)}</p>}</>;
  const codeBox = pair && !expired && <div className="mt-3 rounded-lg bg-inset p-3 text-[12px] text-ink">
    <p>Send this command to your Telegram bot:</p><code className="mt-2 block break-all select-all">/pair {pair.code}</code>
    <button type="button" className="mt-2 rounded-lg border border-hairline/40 px-3 py-2" onClick={() => void run("copy", async () => { await copyTextOrThrow(`/pair ${pair.code}`); setNotice("Pairing command copied."); })} disabled={Boolean(busy)}>Copy pairing command</button>
    <p className="mt-1 text-ink-secondary">Expires {new Date(pair.expiresAt).toLocaleTimeString()}. Status updates automatically while pairing.</p>
    {username && <a href={`https://t.me/${username}`} target="_blank" rel="noreferrer" className="mt-2 inline-block text-accent hover:underline">Open Telegram bot</a>}
  </div>;
  // The save's outcome: this run's, else one kept on the draft (a save that ended after Settings left and came back).
  const failure = error ?? failed;
  const deliveryWarnings = <>
    {(status?.uncertain ?? 0) > 0 && <p role="alert" className="mt-2 text-[12px] text-warning">A message delivery is uncertain. Check Telegram before sending it again.</p>}
    {(status?.rejected ?? 0) > 0 && <p role="alert" className="mt-2 text-[12px] text-danger">A message could not be delivered. It will not be retried automatically.</p>}
  </>;
  const tail = <>
    {status?.resumeMessage && <p role="status" className="mt-3 text-[12px] text-ink-secondary">{status.resumeMessage}</p>}
    {status?.canResume && <button type="button" data-channel-recovery={attention || undefined} disabled={Boolean(busy)} onClick={() => void run("resume", async version => { await api("/api/telegram/resume", { method: "POST", body: "{}" }); await refresh(version); })} className="mt-3 rounded-lg bg-accent px-3 py-2 text-[12px] text-accent-ink disabled:opacity-50">{busy === "resume" ? "Reconnecting…" : "Retry now"}</button>}
    {status?.paired && <p className="mt-3 text-[12px] text-success">{piped ? sw("settings.channels.telegramPaired") : "Connected. Send your bot a message in Telegram to talk to your Chief. Use owner-only buttons to allow once or deny pending actions. Other reviews stay in Murage."}</p>}
    {(status?.pending ?? 0) > 0 && <p role="status" className="mt-2 text-[12px] text-ink-secondary">Telegram work is pending. A confirmed delivery will not be sent twice.</p>}
    {onReading ? <InAdvanced slot="telegram-warnings">{deliveryWarnings}</InAdvanced> : deliveryWarnings}
    {status?.deliveryRetryAt && <p role="status" className="mt-2 text-[12px] text-ink-secondary">A reply is queued for a scheduled delivery retry.</p>}
    {failure && !failure.alert && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{failure.text}</p>}
    {((failure?.alert) || refreshError || status?.error) && <p role="alert" className="mt-2 text-[12px] text-danger">{(failure?.alert ? failure.text : null) ?? refreshError ?? "Telegram reported a connection problem. Refresh status or review your setup."}</p>}
    {notice && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{notice}</p>}
  </>;
  if (!piped) return <section aria-labelledby="telegram-settings-name" className="rounded-xl border border-hairline/40 bg-card p-4">
    <h3 id="telegram-settings-name"className="text-[15px] font-semibold text-ink">Telegram</h3>
    <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">Message your Chief of Staff from Telegram. Messages share the Chief's current conversation. Keep Murage running to receive messages. Your completed pairing reconnects automatically after Murage restarts.</p>
    <p role="status" className="mt-3 text-[12px] font-medium text-ink">{telegramHealthLabel(status, expired, waiting)}</p>
    <h4 className="mt-4 text-[13px] font-medium text-ink">1. Create a Telegram bot</h4>
    <p className="mt-1 text-[12px] text-ink-secondary">Open {botFather} in Telegram, send <code>/newbot</code> and follow the prompts. Copy the bot token it gives you.</p>
    <h4 className="mt-4 text-[13px] font-medium text-ink">{status?.configured ? "2. Token saved" : "2. Save your token"}</h4>
    <p className="mt-1 text-[12px] text-ink-secondary">{tokenStorageLine(Boolean(status?.configured), cloud)}</p>
    {tokenField}
    {lockedLine}
    {replaceLine}
    <div className="mt-3 flex flex-wrap gap-2">{saveButton}{clearButton}</div>
    <h4 className="mt-4 text-[13px] font-medium text-ink">3. Pair with your Chief</h4>
    <p className="mt-1 text-[12px] text-ink-secondary">Create a code, then send the command below to your new bot in a private Telegram chat.</p>
    {pairButtons}
    {codeBox}
    {tail}
  </section>;
  const howThisWorks = <HowThisWorks id="telegram-how-this-works" mode={mode}>
    <TelegramHowThisWorks configured={Boolean(status?.configured)} paired={Boolean(status?.paired)} replaceable={replaceable} cloud={cloud} />
  </HowThisWorks>;
  const midSetup = Boolean((status?.configured && !status.paired) || pair || expired);
  return <section aria-labelledby="telegram-settings-name" className="rounded-xl border border-hairline/40 bg-card p-4">
    <h3 id="telegram-settings-name"className="text-[15px] font-semibold text-ink">Telegram</h3>
    <p role="status" className="mt-3 text-[12px] font-medium text-ink">{telegramHealthLabel(status, expired, waiting)}</p>
    {simple ? (status?.configured ? <>
      <SetupArea id="telegram-setup-area" mode={onReading ? "advanced" : "simple"} label={status?.configured ? "Manage" : "Set up Telegram"} forceOpen={midSetup} controlAnchor="telegram-settings-title" focusFirst={false}>
        {tokenField}
        {lockedLine}
        {replaceLine}
        <div className="mt-3 flex flex-wrap gap-2">{saveButton}{cancelDraft}{clearButton}</div>
        <h4 className="mt-4 text-[13px] font-medium text-ink">Pair with your Chief</h4>
        {pairButtons}
        {codeBox}
      </SetupArea>
    </> : <>
      <p className="mt-3 text-[12px] text-ink-secondary">Get a token: in Telegram, open {botFather} and send <code>/newbot</code>.</p>
      {tokenField}
      <div className="mt-3 flex flex-wrap gap-2">{saveButton}{cancelDraft}{clearButton}{refreshButton}</div>
    </>) : <>
      <h4 className="mt-4 text-[13px] font-medium text-ink">1. Create a Telegram bot</h4>
      <p className="mt-1 text-[12px] text-ink-secondary">In Telegram, open {botFather}, send <code>/newbot</code> and copy the token.</p>
      <h4 className="mt-4 text-[13px] font-medium text-ink">{status?.configured ? "2. Token saved" : "2. Save your token"}</h4>
      {tokenField}
      {lockedLine}
      {replaceLine}
      <div className="mt-3 flex flex-wrap gap-2">{saveButton}{cancelDraft}{clearButton}</div>
      <h4 className="mt-4 text-[13px] font-medium text-ink">3. Pair with your Chief</h4>
      {pairButtons}
      {codeBox}
    </>}
    {tail}
    {howThisWorks}
  </section>;
}
