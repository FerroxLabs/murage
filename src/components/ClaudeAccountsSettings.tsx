import { useFrameDraft } from "@/lib/settings-drafts";
import { useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { t } from "@/lib/i18n";
import { copyTextOrThrow } from "@/lib/copy-text";

export interface ClaudeAccount {
  instanceId: string;
  displayName: string;
  managed: boolean;
  isDefault: boolean;
  configDir: string;
  signInCommand: string;
  signInShell: "sh" | "powershell";
  /** Claude on Amazon Bedrock: the profile, region and the masked account (the full id is shown once, right after Save). */
  bedrock?: { profile: string; region: string; bound: boolean; label: string; accountSuffix?: string };
  snapshot?: { state: "available" | "unavailable"; authenticated?: boolean; reason?: string };
}
/** M9 r3 (ASTRA H1): the body of POST /api/claude-accounts/<id>/bedrock. A new account is not bound yet, so its first Save and check names the
 * profile and region the owner just entered; an empty body (Check again) only reuses values the server already holds. */
export function bedrockBindBody(values: { profile?: string; region?: string }): { profile?: string; region?: string } {
  return values.profile && values.region ? { profile: values.profile, region: values.region } : {};
}
/** Check again: a bound account re-checks what is bound (empty body); an account that never bound names its saved profile and region. */
export function bedrockCheckAgainBody(bedrock: NonNullable<ClaudeAccount["bedrock"]>): { profile?: string; region?: string } {
  return bedrock.bound ? {} : bedrockBindBody(bedrock);
}
/** GET /api/claude-accounts answers { accounts: [...] } on the desktop. Any
 * other body (an older server, a proxy page, an error sent with 200) becomes a
 * readable error for the section's alert. It must never reach render: an
 * undefined list threw in `accounts.find`, React unmounted the whole Engines
 * settings tree, and an Enable click landed on a button already gone (RED2F). */
const readableAccount = (account: unknown): account is ClaudeAccount => Boolean(account) && typeof account === "object"
  && typeof (account as ClaudeAccount).instanceId === "string" && typeof (account as ClaudeAccount).displayName === "string";
export function claudeAccountsFrom(payload: unknown): ClaudeAccount[] {
  const accounts = payload && typeof payload === "object" ? (payload as { accounts?: unknown }).accounts : undefined;
  if (!Array.isArray(accounts) || !accounts.every(readableAccount)) throw new Error(t("claudeAccounts.listUnreadable"));
  return accounts;
}
/** A successful change's own receipt, applied before the list refresh. POST and
 * PATCH answer with the account after a full engine probe; the refresh that
 * follows (GET) probes every engine again, and drawing only after it left a
 * created account missing for seconds under "Account added. Sign in explicitly
 * below" (CLAC1). An unreadable receipt keeps the drawn list unchanged, so only
 * a validated body reaches render and the refresh still reconciles it. */
export function claudeAccountsAfterChange(accounts: ClaudeAccount[], method: string, id: string | undefined, receipt: unknown): ClaudeAccount[] {
  const body = receipt && typeof receipt === "object" ? receipt as { account?: unknown; removed?: unknown } : {};
  if (method === "DELETE") return id && body.removed === true ? accounts.filter(account => account.instanceId !== id) : accounts;
  const account = body.account;
  if (!readableAccount(account) || (method === "PATCH" && account.instanceId !== id)) return accounts;
  const index = accounts.findIndex(entry => entry.instanceId === account.instanceId);
  if (index >= 0) return accounts.map((entry, position) => position === index ? account : entry);
  return method === "POST" ? [...accounts, account] : accounts;
}
/** Orders the section's two list writers. A list response may draw only when
 * no newer list was requested and no change receipt was drawn after it was
 * requested. A slow first list, or a Refresh, that answered after a create or
 * rename used to redraw the older list over the receipt's row (CLAC2). */
export function claudeAccountsListOrder() {
  let requests = 0, receipts = 0;
  return {
    /** Call when a list request leaves; the returned check says whether its answer may still draw. */
    request() { const request = ++requests, drawn = receipts; return () => request === requests && drawn === receipts; },
    /** Call as a change receipt is drawn: every list requested before it is now older than the section. */
    receipt() { receipts++; },
  };
}
/** The section's change sequence. `busy` (every button greyed) spans the
 * request and the section's own list, which probes Claude instances only. The
 * page's engine list (`fleet`: EnginesSettings passes refreshInstances, GET
 * /api/instances, catalog refresh plus a snapshot of every engine) runs only
 * after `busy` is cleared: awaiting it inside `busy` greyed every account
 * button for one full-fleet probe per create, rename or remove (CLAC2
 * verifier, CLAC3). Fleet refreshes run one at a time, each requested after
 * the previous answered, so the last answer reflects the last change. A fleet
 * refresh that fails (the store's refreshInstances rejects when GET
 * /api/instances does, FOLLOW4) is reported as such: the change was saved and
 * the section's own list drawn, but the engine list may not show it yet. */
export interface ClaudeAccountChangeSection {
  /** Sends the change; resolves with the server's receipt. */
  request(method: string, id: string | undefined, body: unknown): Promise<unknown>;
  /** Draws a successful receipt: the row, the notice, the closed form. */
  draw(method: string, id: string | undefined, receipt: unknown): void;
  /** The section's own list (GET /api/claude-accounts). */
  load(): Promise<void>;
  /** The page's engine list, when the section has one to keep current. */
  fleet(): Promise<void> | undefined;
  busy(value: boolean): void;
  error(message: string): void;
}
export function claudeAccountChanger(section: ClaudeAccountChangeSection) {
  let gate = false, fleet: Promise<void> = Promise.resolve();
  return async (method: string, id?: string, body?: unknown) => {
    if (gate) return;
    gate = true; section.busy(true);
    let drawn = false;
    try {
      const receipt = await section.request(method, id, body);
      section.draw(method, id, receipt); drawn = true;
      try { await section.load(); } catch { section.error(t("claudeAccounts.refreshError")); }
    } catch (cause) { section.error(cause instanceof Error ? cause.message : t("claudeAccounts.changeError")); }
    finally { gate = false; section.busy(false); }
    if (!drawn) return;
    fleet = fleet.then(() => section.fleet()).then(() => undefined, () => section.error(t("claudeAccounts.fleetRefreshError")));
    await fleet;
  };
}
const button = "rounded-lg border border-hairline/40 px-3 py-2 text-xs text-ink hover:bg-raised/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const input = "mt-1 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function ClaudeAccountsSettings({ onChanged }: { onChanged?: () => Promise<void> }) {
  const [accounts, setAccounts] = useState<ClaudeAccount[]>([]);
  const [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<string | null>(null), [removing, setRemoving] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState(""), [configDir, setConfigDir] = useState("");
  const [bedrockForm, setBedrockForm] = useState(false), [bedrockName, setBedrockName] = useState(""), [bedrockProfile, setBedrockProfile] = useState(""), [bedrockRegion, setBedrockRegion] = useState("us-east-1");
  const [profileNames, setProfileNames] = useState<string[]>([]);
  const [order] = useState(claudeAccountsListOrder), fleet = useRef(onChanged);
  fleet.current = onChanged;
  const load = async () => {
    const fresh = order.request();
    try {
      const payload = await api("/api/claude-accounts");
      if (!fresh()) return;
      setAccounts(claudeAccountsFrom(payload)); setLoaded(true);
    } catch (cause) { if (fresh()) throw cause; }
  };
  useEffect(() => { void load().catch(cause => setError(cause.message)); }, []);
  const [change] = useState(() => claudeAccountChanger({
    request: (method, id, body) => api(`/api/claude-accounts${id ? `/${encodeURIComponent(id)}` : ""}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
    draw: (method, id, receipt) => {
      setEditing(null); setRemoving(null);
      order.receipt();
      setAccounts(current => claudeAccountsAfterChange(current, method, id, receipt));
      setNotice(t(method === "POST" ? "claudeAccounts.added" : method === "DELETE" ? "claudeAccounts.removed" : "claudeAccounts.saved"));
    },
    load, fleet: () => fleet.current?.(),
    busy: value => { setBusy(value); if (value) { setError(""); setNotice(""); } },
    error: setError,
  }));
  const edit = (account?: ClaudeAccount) => {
    setEditing(account?.instanceId ?? "new"); setRemoving(null); setDisplayName(account?.displayName ?? "");
    setConfigDir(account?.configDir ?? ""); setError(""); setNotice("");
  };
  const current = accounts.find(account => account.instanceId === editing);
  useFrameDraft((editing !== null && (displayName !== (current?.displayName ?? "") || configDir !== (current?.configDir ?? "")))
    || (bedrockForm && Boolean(bedrockName || bedrockProfile || bedrockRegion !== "us-east-1")));
  /** Save (new engine, or Check again with no body): the server runs the identity check and answers the one line Settings shows. */
  const bindBedrock = async (id: string, body: { profile?: string; region?: string }) => {
    setBusy(true); setError(""); setNotice("");
    try {
      const answer = await api(`/api/claude-accounts/${encodeURIComponent(id)}/bedrock`, { method: "POST", body: JSON.stringify(body) }) as { line?: string };
      setNotice(answer.line ?? ""); setBedrockForm(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("claudeAccounts.changeError")); }
    finally { setBusy(false); }
    try { await load(); } catch { setError(t("claudeAccounts.refreshError")); }
  };
  const addBedrock = async () => {
    setBusy(true); setError(""); setNotice("");
    try {
      const receipt = await api("/api/claude-accounts", { method: "POST", body: JSON.stringify({ displayName: bedrockName.trim(), bedrock: { profile: bedrockProfile.trim(), region: bedrockRegion.trim() } }) }) as { account?: { instanceId?: string } };
      setBusy(false);
      if (receipt.account?.instanceId) await bindBedrock(receipt.account.instanceId, bedrockBindBody({ profile: bedrockProfile.trim(), region: bedrockRegion.trim() }));
      await fleet.current?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("claudeAccounts.changeError")); setBusy(false); }
  };
  const openBedrock = () => {
    setBedrockForm(true); setEditing(null); setRemoving(null); setError(""); setNotice("");
    void api("/api/bedrock/profiles").then(answer => setProfileNames(Array.isArray((answer as { profiles?: unknown }).profiles) ? (answer as { profiles: string[] }).profiles : []), () => setProfileNames([]));
  };
  const copy = async (account: ClaudeAccount) => {
    try { await copyTextOrThrow(account.signInCommand); setNotice(t("claudeAccounts.copied", { name: account.displayName })); }
    catch { setError(t("claudeAccounts.copyError")); }
  };
  return <section aria-label="Claude accounts" className="space-y-3 rounded-xl bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="claude-accounts-title" tabIndex={-1} className="text-[15px] font-medium text-ink outline-none">Claude accounts</h3><div className="flex gap-2">
      <button type="button" className={button} disabled={busy} onClick={() => { setError(""); void load().catch(cause => setError(cause.message)); }}>{t("claudeAccounts.refresh")}</button>
      <button type="button" data-setting-control="claude-accounts-heading" className={button} disabled={busy} onClick={() => edit()}>{t("claudeAccounts.add")}</button>
      <button type="button" className={button} disabled={busy} onClick={openBedrock}>Add Claude on Amazon Bedrock</button>
    </div></div>
    <p className="text-xs leading-relaxed text-ink-secondary">{t("claudeAccounts.keepsLogin")}</p>
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {notice && <p role="status" className="text-xs text-ink">{notice}</p>}
    {!loaded && !error && <p role="status" className="text-xs text-ink-secondary">Loading accounts...</p>}
    {accounts.map(account => <div key={account.instanceId} data-claude-account={account.instanceId} className="space-y-2 rounded-lg border border-hairline/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><p className="break-words text-sm text-ink">{account.displayName}{account.isDefault ? " · Default" : ""}</p>
        <p className="text-xs text-ink-secondary">{account.bedrock ? account.bedrock.label : account.snapshot?.state === "unavailable" ? "CLI unavailable" : account.snapshot?.authenticated === true ? "Signed in" : account.snapshot?.authenticated === false ? "Sign-in required" : "Sign-in not verified"}</p></div>
        <div className="flex gap-2"><button type="button" className={button} disabled={busy} aria-label={`Edit ${account.displayName} account`} onClick={() => edit(account)}>Edit</button>
          {!account.isDefault && <button type="button" className={button} disabled={busy} aria-label={`Remove ${account.displayName} account`} onClick={() => { setRemoving(account.instanceId); setEditing(null); }}>Remove</button>}</div></div>
      {account.bedrock && <div className="space-y-1"><p className="text-xs text-ink-secondary">Profile <code>{account.bedrock.profile}</code> in {account.bedrock.region}. This AWS account pays for Bedrock use. Murage does not.</p>
        <button type="button" className={button} disabled={busy} onClick={() => void bindBedrock(account.instanceId, bedrockCheckAgainBody(account.bedrock!))}>Check again</button></div>}
      {!account.bedrock && <p className="break-all text-xs text-ink-secondary">{account.managed ? account.configDir : "Existing default or inherited Claude configuration (unchanged)"}</p>}
      {account.signInCommand && <div><p className="text-xs text-ink">{t("claudeAccounts.instructionsTitle", { name: account.displayName })}</p>
        <p className="mt-2 text-xs leading-relaxed text-ink-secondary">{t("claudeAccounts.instructions", { shell: account.signInShell === "powershell" ? "PowerShell" : t("claudeAccounts.terminal") })}</p>
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-inset p-2 text-xs text-ink">{account.signInCommand}</pre>
        <button type="button" className={`${button} mt-2`} onClick={() => void copy(account)}>{t("claudeAccounts.copySignIn", { name: account.displayName })}</button>
      </div>}
      {removing === account.instanceId && <div className="space-y-2 rounded bg-inset p-3 text-xs text-ink"><p>{t("claudeAccounts.removeConfirm", { name: account.displayName })}</p><div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={busy} onClick={() => void change("DELETE", account.instanceId)}>{t("claudeAccounts.confirmRemoval", { name: account.displayName })}</button><button type="button" className={button} disabled={busy} onClick={() => setRemoving(null)}>{t("claudeAccounts.cancelRemoval")}</button></div></div>}
    </div>)}
    {editing !== null && <form aria-label={editing === "new" ? "Add Claude account" : "Edit Claude account"} className="space-y-3 rounded-lg bg-inset p-3" onSubmit={event => { event.preventDefault(); if (!displayName.trim()) return; void change(editing === "new" ? "POST" : "PATCH", editing === "new" ? undefined : editing, { displayName: displayName.trim(), ...(editing === "new" || (current?.managed && configDir.trim() !== current.configDir) ? { configDir: configDir.trim() } : {}) }); }}>
      <label className="block text-xs text-ink">Account name<input autoFocus className={input} value={displayName} maxLength={80} required disabled={busy} onChange={event => setDisplayName(event.target.value)} /></label>
      {(editing === "new" || current?.managed) && <label className="block text-xs text-ink">Configuration directory{editing === "new" ? " (optional)" : ""}<input className={input} value={configDir} maxLength={4096} spellCheck={false} required={editing !== "new"} disabled={busy} placeholder="Leave blank for a new isolated directory" onChange={event => setConfigDir(event.target.value)} /><span className="mt-1 block text-ink-secondary">Use an absolute path or ~/ path. Existing credentials are never moved or copied.</span></label>}
      <div className="flex gap-2"><button type="submit" className={button} disabled={busy || !displayName.trim()}>{t(busy ? "claudeAccounts.saving" : editing === "new" ? "claudeAccounts.create" : "claudeAccounts.save")}</button><button type="button" className={button} disabled={busy} onClick={() => setEditing(null)}>{t("claudeAccounts.cancel")}</button></div>
    </form>}
    {bedrockForm && <form aria-label="Add Claude on Amazon Bedrock" className="space-y-3 rounded-lg bg-inset p-3" onSubmit={event => { event.preventDefault(); if (bedrockName.trim() && bedrockProfile.trim()) void addBedrock(); }}>
      <p className="text-xs leading-relaxed text-ink-secondary">Runs Claude through Amazon Bedrock on your own AWS account, using a profile from your AWS files. Your AWS account pays for that use; Murage creates nothing in AWS and keeps no AWS secret.</p>
      <label className="block text-xs text-ink">Account name<input autoFocus className={input} value={bedrockName} maxLength={80} required disabled={busy} onChange={event => setBedrockName(event.target.value)} /></label>
      <label className="block text-xs text-ink">AWS profile<input className={input} list="bedrock-profile-names" value={bedrockProfile} maxLength={64} spellCheck={false} required disabled={busy} onChange={event => setBedrockProfile(event.target.value)} /></label>
      <datalist id="bedrock-profile-names">{profileNames.map(name => <option key={name} value={name} />)}</datalist>
      <label className="block text-xs text-ink">Region<input className={input} value={bedrockRegion} maxLength={32} spellCheck={false} required disabled={busy} onChange={event => setBedrockRegion(event.target.value)} /></label>
      <div className="flex gap-2"><button type="submit" className={button} disabled={busy || !bedrockName.trim() || !bedrockProfile.trim()}>Save and check</button><button type="button" className={button} disabled={busy} onClick={() => setBedrockForm(false)}>Cancel</button></div>
    </form>}
  </section>;
}
