// SPDX-License-Identifier: AGPL-3.0-or-later
import { useFrameDraft } from "@/lib/settings-drafts";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { QRCodeSVG } from "qrcode.react";
import { sw } from "@/lib/settings-words";
import { isCloudOrigin } from "@/lib/cloud-workspace";
import { WHATSAPP_CLOUD_COPY } from "@/lib/channel-credentials";
import { api } from "@/state/store";
import { HowThisWorks, InAdvanced, SetupArea, Switch } from "./SettingsPrimitives";
import { RevealedSetting } from "./settings/AdvancedModeCard";
import { SetRow } from "./settings/SettingRows";
import type { ChannelReading } from "./settings/pages/ChannelsPage";
import type { SettingsMode } from "@/lib/settings-mode";

export type WhatsAppLinkState = "idle" | "verifying" | "linking" | "restarting" | "connected" | "retry" | "logged-out" | "conflict" | "blocked";
export interface WhatsAppGroupEntry { jid: string; name?: string; activation: "mention" | "always" }
export interface WhatsAppSettingsValue {
  mode: "self-chat" | "contacts"; allowFrom: string[];
  groups: { policy: "disabled" | "allowlist"; allow: WhatsAppGroupEntry[]; senders: "members" | "allowlist" };
  readReceipts: boolean; quoteReplies: "off" | "groups" | "all";
}
export interface WhatsAppPairingRequest { id: string; name: string | null; number: string; expiresAt: number }
export interface WhatsAppStatus {
  state: WhatsAppLinkState; linked: boolean; enabled: boolean; busy: boolean; error: string | null; blockedReason: string | null;
  nextRetryAt: number | null; pending: number; uncertain: number; rejected: number; needsReview: number;
  ingressWriteFailed: boolean; catchUpTruncated: boolean; setAside: boolean; number: string | null; targetBotId?: string;
  canUnlink?: true;
  qr?: { text: string; version: number }; pairingCode?: { code: string; phone: string };
  /** Set by a Cloud home's server: the lines that say "this computer" take their Cloud words. */
  cloud?: boolean;
  pairing: WhatsAppPairingRequest[]; settings: WhatsAppSettingsValue;
}
const STATES = new Set<string>(["idle", "verifying", "linking", "restarting", "connected", "retry", "logged-out", "conflict", "blocked"]);
const bad = () => new Error("WhatsApp status unavailable");
const count = (v: unknown) => { if (!Number.isSafeInteger(v) || Number(v) < 0) throw bad(); return Number(v); };
const short = (v: unknown, max: number) => { if (typeof v !== "string" || v.length > max) throw bad(); return v; };
const flag = (v: unknown) => { if (typeof v !== "boolean") throw bad(); return v; };

export function whatsappStatusFrom(value: unknown): WhatsAppStatus {
  if (!value || typeof value !== "object") throw bad();
  const v = value as Record<string, unknown>;
  // The service reports "verifying" while it brings a saved link back (server/channels/whatsapp/service.ts), on this computer and on a
  // Cloud home alike: that is "Checking WhatsApp…", not "status unavailable".
  if (!STATES.has(String(v.state))) throw bad();
  const s = v.settings as Record<string, unknown> | undefined, g = s?.groups as Record<string, unknown> | undefined;
  if (!s || !g || !Array.isArray(s.allowFrom) || !Array.isArray(g.allow) || !Array.isArray(v.pairing)) throw bad();
  if (s.mode !== "self-chat" && s.mode !== "contacts") throw bad();
  if (g.policy !== "disabled" && g.policy !== "allowlist") throw bad();
  if (g.senders !== "members" && g.senders !== "allowlist") throw bad();
  if (s.quoteReplies !== "off" && s.quoteReplies !== "groups" && s.quoteReplies !== "all") throw bad();
  if (v.nextRetryAt !== null && v.nextRetryAt !== undefined && (typeof v.nextRetryAt !== "number" || !Number.isFinite(v.nextRetryAt))) throw bad();
  const result: WhatsAppStatus = {
    state: v.state as WhatsAppLinkState, linked: flag(v.linked), enabled: flag(v.enabled), busy: flag(v.busy),
    error: v.error === null || v.error === undefined ? null : short(v.error, 120),
    blockedReason: v.blockedReason === null || v.blockedReason === undefined ? null : short(v.blockedReason, 60),
    nextRetryAt: typeof v.nextRetryAt === "number" ? v.nextRetryAt : null,
    pending: count(v.pending), uncertain: count(v.uncertain), rejected: count(v.rejected), needsReview: count(v.needsReview),
    ingressWriteFailed: v.ingressWriteFailed === true, catchUpTruncated: v.catchUpTruncated === true, setAside: v.setAside === true,
    number: v.number === null || v.number === undefined ? null : short(v.number, 40),
    pairing: v.pairing.map(p => {
      const r = p as Record<string, unknown>;
      if (!Number.isFinite(r.expiresAt)) throw bad();
      return { id: short(r.id, 40), name: r.name === null || r.name === undefined ? null : short(r.name, 80), number: short(r.number, 40), expiresAt: Number(r.expiresAt) };
    }),
    settings: {
      mode: s.mode, allowFrom: s.allowFrom.map(x => short(x, 200)), readReceipts: s.readReceipts === true, quoteReplies: s.quoteReplies,
      groups: { policy: g.policy, senders: g.senders, allow: g.allow.map(x => {
        const r = x as Record<string, unknown>;
        if (r.activation !== "mention" && r.activation !== "always") throw bad();
        return { jid: short(r.jid, 200), ...(typeof r.name === "string" ? { name: r.name.slice(0, 120) } : {}), activation: r.activation };
      }) },
    },
  };
  if (v.cloud === true) result.cloud = true;
  if (v.canUnlink === true) result.canUnlink = true;
  if (v.targetBotId !== undefined) result.targetBotId = short(v.targetBotId, 180);
  const qr = v.qr as Record<string, unknown> | undefined;
  if (qr && typeof qr.text === "string" && qr.text.length <= 4096) result.qr = { text: qr.text, version: Number(qr.version) || 0 };
  const code = v.pairingCode as Record<string, unknown> | undefined;
  if (code && typeof code.code === "string" && /^[A-Za-z0-9]{4,16}$/.test(code.code)) result.pairingCode = { code: code.code, phone: typeof code.phone === "string" ? code.phone.slice(0, 20) : "" };
  return result;
}

export function whatsappMessage(status: WhatsAppStatus | null): string {
  if (!status) return sw("whatsapp.health.checking");
  switch (status.state) {
    case "idle": return sw("whatsapp.health.idle");
    case "verifying": return sw("whatsapp.health.checking");
    case "linking": return status.pairingCode ? sw("whatsapp.state.linkingCode") : sw("whatsapp.state.linking");
    case "restarting": return sw("whatsapp.state.restarting");
    case "connected": return status.number ? sw("whatsapp.state.connected", { number: status.number, device: sw("whatsapp.device") }) : sw("whatsapp.state.connectedNoNumber", { device: sw("whatsapp.device") });
    case "retry": return sw("whatsapp.state.retry");
    case "logged-out": return sw("whatsapp.state.loggedOut");
    case "conflict": return sw("whatsapp.state.conflict");
    case "blocked":
      if (status.error === "cloud-api-not-available") return sw("whatsapp.state.blocked.cloud");
      switch (status.blockedReason) {
        case "forbidden": return sw("whatsapp.state.blocked.forbidden");
        case "multidevice-mismatch": return sw("whatsapp.state.blocked.update");
        case "retry-limit": return sw("whatsapp.state.blocked.retryLimit");
        case "identity-mismatch": return sw("whatsapp.state.blocked.otherPhone");
        case "wipe-failed": return sw("whatsapp.state.blocked.wipeFailed");
        case "credential-store": return sw("whatsapp.state.blocked.credentialStore");
        case "key-missing": case "auth-unreadable": case "auth-dir": return whatsappCloud(status) ? WHATSAPP_CLOUD_COPY.unreadable : sw("whatsapp.state.blocked.unreadable");
        default: return sw("whatsapp.state.blocked.other");
      }
  }
}
/** Digits only, with a country code: what the allowlist stores. */
export function normalizeWhatsAppNumber(value: string): string | null {
  const digits = value.replace(/[\s().+-]/g, "");
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

const inputClass = "mt-1 min-h-11 w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink focus-visible:ring-2 focus-visible:ring-accent-border disabled:opacity-50";
const buttonClass = "min-h-11 rounded-lg border border-hairline/40 px-3 py-2 text-[12px] text-ink hover:bg-control disabled:opacity-50";
const primaryClass = "min-h-11 rounded-lg bg-accent px-3 py-2 text-[12px] text-accent-ink hover:brightness-110 disabled:opacity-50";
const checkClass = "flex min-h-11 items-center gap-2 text-[12px] text-ink";
interface PersonChoice { personId: string; label: string }
interface Groups { jid: string; name: string }

/** A Cloud home's card: the paired window by its origin, so an older home that sends no `cloud` flag (or no status yet) still gets
 * the Cloud words that only name the place; or a home that says so in its status. */
export function whatsappCloud(status: Pick<WhatsAppStatus, "cloud"> | null, cloudWindow: boolean = isCloudOrigin()): boolean {
  return cloudWindow || status?.cloud === true;
}
export interface WhatsAppCopy { how: string; local: string | null; phoneCleanup: string | null; unlinkConfirm: string }
/** The lines that say "this computer" on the desktop, and their approved Cloud words. The storage line ("left out of its backups",
 * with the phone clause) is true only on a home that leaves the WhatsApp session out of its backups, and only such a home sends
 * `cloud: true`; on a Cloud window whose home says nothing only its last two sentences stay, which are true on every home
 * (MAIN-PENDING: a storage line for those homes). The place-only lines (how, unlink) take the Cloud words from the window's origin. */
export function whatsappCopy(status: Pick<WhatsAppStatus, "cloud"> | null, cloudWindow: boolean = isCloudOrigin()): WhatsAppCopy {
  const cloud = { how: WHATSAPP_CLOUD_COPY.how, unlinkConfirm: WHATSAPP_CLOUD_COPY.unlinkConfirm };
  if (status?.cloud === true) return { ...cloud, local: WHATSAPP_CLOUD_COPY.local, phoneCleanup: WHATSAPP_CLOUD_COPY.phoneCleanup };
  if (cloudWindow) return { ...cloud, local: WHATSAPP_CLOUD_COPY.localGeneric, phoneCleanup: null };
  return { how: sw("whatsapp.risk.how"), local: sw("whatsapp.risk.local"), phoneCleanup: null, unlinkConfirm: sw("whatsapp.unlinkConfirm") };
}
/** SIMPLE-COPY 1: the sentences Simple moves off the card, word for word, in this order. */
export function WhatsAppHowThisWorks({ copy = whatsappCopy(null, false) }: { copy?: WhatsAppCopy } = {}) {
  return <>
    <p>{sw("whatsapp.intro")}</p>
    <p className="font-medium text-ink">{sw("whatsapp.risk.title")}</p>
    <p>{copy.how}</p><p>{sw("whatsapp.risk.unofficial")}</p>{copy.local && <p>{copy.local}</p>}{copy.phoneCleanup && <p>{copy.phoneCleanup}</p>}<p>{sw("whatsapp.risk.official")}</p>
    <p>{sw("whatsapp.mode.help")}</p>
  </>;
}
function WhatsAppOption({ slot, rows, children }: { slot: string; rows: boolean; children: ReactNode }) {
  return rows ? <InAdvanced slot={slot}>{children}</InAdvanced> : <>{children}</>;
}

export function WhatsAppSettings({ mode, arrivalAnchor, onReading }: {
  mode?: SettingsMode; arrivalAnchor?: string | null; onReading?: (reading: ChannelReading) => void;
} = {}) {
  const piped = mode !== undefined;
  const revealed = useContext(RevealedSetting)?.id;
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const rows = Boolean(onReading);
  const [refreshError, setRefreshError] = useState(false);
  const ingressWriteFailed = status?.ingressWriteFailed === true;
  const attention = ingressWriteFailed || Boolean(status && status.uncertain + status.rejected + status.needsReview > 0);
  useEffect(() => {
    if (refreshError) onReading?.({ connected: null, manage: Boolean(status?.linked || status?.canUnlink), attention, ingressWriteFailed });
    else if (status) onReading?.({ connected: status.state === "connected" && status.linked && status.enabled,
      manage: status.linked || status.canUnlink === true, detail: whatsappMessage(status), attention, ingressWriteFailed });
  }, [status, refreshError, attention, ingressWriteFailed, onReading]);
  const [busy, setBusy] = useState<string | null>(null), [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [method, setMethod] = useState<"qr" | "code">("qr"), [phone, setPhone] = useState("");
  const [confirmUnlink, setConfirmUnlink] = useState(false), [allowInput, setAllowInput] = useState(""), [allowError, setAllowError] = useState(false);
  useFrameDraft(allowInput.length > 0);
  const [codes, setCodes] = useState<Record<string, string>>({}), [personFor, setPersonFor] = useState<Record<string, string>>({});
  const [people, setPeople] = useState<PersonChoice[]>([]), [groups, setGroups] = useState<Groups[] | null>(null);
  const gate = useRef(false), version = useRef(0), mounted = useRef(true);
  const apply = (value: unknown, expected: number) => {
    const next = whatsappStatusFrom(value);
    if (!mounted.current || version.current !== expected) return;
    setStatus(next); setRefreshError(false);
  };
  const refresh = async (expected: number) => { apply(await api("/api/whatsapp/status"), expected); };
  const run = async (action: string, work: (expected: number) => Promise<void>) => {
    if (gate.current) return; gate.current = true; const expected = ++version.current;
    setBusy(action); setError(null); setNotice(null);
    try { await work(expected); }
    catch {
      if (mounted.current && expected === version.current) {
        setError(sw(`whatsapp.error.${action}`) || sw("whatsapp.error.status"));
        if (action === "status") setRefreshError(true);
        else try { await refresh(expected); } catch { setRefreshError(true); }
      }
    } finally { gate.current = false; if (mounted.current) setBusy(null); }
  };
  useEffect(() => { mounted.current = true; void run("status", refresh); return () => { mounted.current = false; version.current++; }; }, []);
  useEffect(() => {
    let active = true, inFlight = false;
    const timer = window.setInterval(async () => {
      if (gate.current || inFlight) return;
      inFlight = true; const expected = version.current;
      try { const next = await api("/api/whatsapp/status"); if (active) apply(next, expected); }
      catch { if (active && version.current === expected) setRefreshError(true); }
      finally { inFlight = false; }
    }, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  const pendingCount = status?.pairing.length ?? 0;
  useEffect(() => {
    if (!pendingCount) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await api("/api/memory/action", { method: "POST", body: JSON.stringify({ action: "humans" }) }) as { ownerPersonId?: string; bindings?: Array<{ active?: boolean; personId?: string | null; origin?: { platform?: string; userId?: string } }> };
        const seen = new Set<string>(), list: PersonChoice[] = [];
        for (const b of res.bindings ?? []) if (b.active && b.personId && b.personId !== res.ownerPersonId && !seen.has(b.personId)) { seen.add(b.personId); list.push({ personId: b.personId, label: `${b.origin?.platform ?? ""} ${b.origin?.userId ?? ""}`.trim() }); }
        if (!cancelled) setPeople(list);
      } catch { if (!cancelled) setPeople([]); }
    })();
    return () => { cancelled = true; };
  }, [pendingCount]);

  const linkState = status?.state ?? "idle";
  const canLink = !status || ["idle", "logged-out", "conflict", "blocked"].includes(linkState);
  const canResume = linkState === "retry" || (linkState === "blocked" && status?.blockedReason === "retry-limit");
  const canUnlink = linkState !== "idle" || status?.canUnlink === true;
  const settings = status?.settings;
  const saveSettings = (patch: Partial<WhatsAppSettingsValue>) => run("save", async expected => {
    await api("/api/config", { method: "PATCH", body: JSON.stringify({ whatsapp: patch }) });
    await refresh(expected); if (mounted.current) setNotice(sw("whatsapp.saved"));
  });
  const link = (via: "qr" | "code") => run("link", async expected => {
    if (via === "code" && !phone.replace(/\D/g, "").match(/^\d{8,15}$/)) { setError(sw("whatsapp.error.phone")); return; }
    apply(await api("/api/whatsapp/link", { method: "POST", body: JSON.stringify(via === "code" ? { method: "code", phone: phone.replace(/\D/g, "") } : { method: "qr" }) }), expected);
  });
  const addAllow = () => {
    const n = normalizeWhatsAppNumber(allowInput);
    if (!n) { setAllowError(true); return; }
    setAllowError(false); setAllowInput("");
    if (settings && !settings.allowFrom.includes(n)) void saveSettings({ allowFrom: [...settings.allowFrom, n] });
  };
  const groupsFor = settings?.groups;
  const setGroups_ = (next: Partial<WhatsAppSettingsValue["groups"]>) => groupsFor && saveSettings({ groups: { ...groupsFor, ...next } });
  const toggleGroup = (g: Groups, on: boolean) => {
    if (!groupsFor) return;
    const rest = groupsFor.allow.filter(x => x.jid !== g.jid);
    void setGroups_({ allow: on ? [...rest, { jid: g.jid, name: g.name, activation: "mention" }] : rest });
  };
  const setActivation = (jid: string, activation: "mention" | "always") => groupsFor && setGroups_({ allow: groupsFor.allow.map(x => x.jid === jid ? { ...x, activation } : x) });
  const shownGroups: Array<{ jid: string; name: string; entry?: WhatsAppGroupEntry }> = [];
  for (const g of groups ?? []) shownGroups.push({ ...g, entry: groupsFor?.allow.find(x => x.jid === g.jid) });
  for (const e of groupsFor?.allow ?? []) if (!shownGroups.some(g => g.jid === e.jid)) shownGroups.push({ jid: e.jid, name: e.name ?? sw("whatsapp.groups.saved"), entry: e });
  const off = Boolean(busy) || !status || status.busy;
  const copy = whatsappCopy(status);
  const modeChoices = settings && <div role="radiogroup" aria-label={sw("whatsapp.mode.title")} className={rows ? "flex flex-wrap gap-x-3" : undefined}>
    {(["self-chat", "contacts"] as const).map(m => <label key={m} className={checkClass}>
      <input type="radio" name="whatsapp-mode" checked={settings.mode === m} disabled={off} onChange={() => void saveSettings({ mode: m })} />{m === "self-chat" ? sw("whatsapp.mode.self") : sw("whatsapp.mode.contacts")}</label>)}
  </div>;
  const quotes = settings && <select name="whatsapp-quote" aria-label={sw("whatsapp.options.quote")} value={settings.quoteReplies} disabled={off}
    className={rows ? "min-h-9 rounded-lg border border-ink-secondary bg-card px-3 text-[13px] text-ink" : inputClass} onChange={e => void saveSettings({ quoteReplies: e.target.value as "off" | "groups" | "all" })}>
    <option value="off">{sw("whatsapp.options.quoteOff")}</option><option value="groups">{sw("whatsapp.options.quoteGroups")}</option><option value="all">{sw("whatsapp.options.quoteAll")}</option>
  </select>;

  return <section aria-labelledby="whatsapp-settings-name" className="min-w-0 rounded-xl border border-hairline/40 bg-card p-4">
    <h3 id="whatsapp-settings-name"className="text-[15px] font-semibold text-ink">{sw("whatsapp.title")}</h3>
    {!piped && <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{sw("whatsapp.intro")}</p>}
    {!piped && <div className="mt-3 rounded-lg bg-inset p-3 text-[12px] leading-relaxed text-ink-secondary">
      <h4 className="text-[13px] font-medium text-ink">{sw("whatsapp.risk.title")}</h4>
      <p className="mt-1">{copy.how}</p><p className="mt-2">{sw("whatsapp.risk.unofficial")}</p>{copy.local && <p className="mt-2">{copy.local}</p>}
      {copy.phoneCleanup && <p className="mt-2">{copy.phoneCleanup}</p>}
      <p className="mt-2">{sw("whatsapp.risk.official")}</p>
    </div>}
    <p role="status" className="mt-3 text-[12px] font-medium text-ink">{whatsappMessage(status)}</p>
    {status?.setAside && <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.setAside")}</p>}
    {status?.state === "connected" && <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.status.chief")}</p>}
    <SetupArea id="whatsapp-setup-area" mode={rows ? "advanced" : mode ?? "advanced"} label={status?.linked || status?.canUnlink ? sw("whatsapp.simple.manage") : sw("whatsapp.simple.setUp")} forceOpen={linkState === "linking" || confirmUnlink || !!status?.linked || revealed === "channels.allow-lists" || revealed === "channels.whatsapp-groups"} controlAnchor="whatsapp-settings-title" arrivalAnchor={arrivalAnchor} focusFirst={false}>
    {piped && <p className="mt-3 text-[12px] text-ink-secondary">{sw("whatsapp.risk.short")}</p>}
    {canLink && <div className="mt-3">
      {method === "code" && <label className="block text-[12px] text-ink-secondary">{sw("whatsapp.link.phone")}
        <input name="whatsapp-phone" type="tel" inputMode="numeric" autoComplete="off" maxLength={24} value={phone} disabled={off} onChange={e => setPhone(e.target.value)} className={inputClass} />
        <span className="mt-1 block">{sw("whatsapp.link.phoneHelp")}</span></label>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" data-setting-control="whatsapp-settings-title" className={primaryClass} disabled={off} onClick={() => void link(method)}>{busy === "link" ? sw("whatsapp.link.starting") : linkState === "idle" ? sw("whatsapp.link.qr") : sw("whatsapp.link.relink")}</button>
        <button type="button" className={buttonClass} disabled={off} onClick={() => setMethod(method === "qr" ? "code" : "qr")}>{method === "qr" ? sw("whatsapp.link.code") : sw("whatsapp.link.qrInstead")}</button>
      </div>
    </div>}
    {linkState === "linking" && <div className="mt-3 rounded-lg bg-inset p-3 text-[12px] text-ink">
      {status?.pairingCode ? <>
        <p className="text-ink-secondary">{sw("whatsapp.link.codeSteps")}</p>
        <code className="mt-2 block text-[22px] tracking-[0.3em] select-all" aria-label={sw("whatsapp.pairing.code")}>{status.pairingCode.code}</code>
        {status.pairingCode.phone && <p className="mt-1 text-ink-secondary">{sw("whatsapp.link.codeFor", { number: `+${status.pairingCode.phone}` })}</p>}
      </> : status?.qr ? <>
        <p className="text-ink-secondary">{sw("whatsapp.link.steps")}</p>
        <div className="mt-2 inline-block rounded-lg bg-white p-3" role="img" aria-label={sw("whatsapp.link.qrAlt")}><QRCodeSVG value={status.qr.text} size={256} /></div>
        <p className="mt-2 text-ink-secondary">{sw("whatsapp.link.sameDevice")}</p>
        <button type="button" className={`${buttonClass} mt-2`} disabled={off} onClick={() => setMethod("code")}>{sw("whatsapp.link.code")}</button>
      </> : <p className="text-ink-secondary">{sw("whatsapp.link.waiting")}</p>}
    </div>}
    {linkState === "linking" && method === "code" && !status?.pairingCode && <div className="mt-2">
      <label className="block text-[12px] text-ink-secondary">{sw("whatsapp.link.phone")}
        <input name="whatsapp-phone" type="tel" inputMode="numeric" autoComplete="off" maxLength={24} value={phone} disabled={off} onChange={e => setPhone(e.target.value)} className={inputClass} /></label>
      <button type="button" className={`${primaryClass} mt-2`} disabled={off} onClick={() => void link("code")}>{sw("whatsapp.link.code")}</button>
    </div>}

    <div className="mt-3 flex flex-wrap gap-2">
      {canResume && <button type="button" className={buttonClass} disabled={off} onClick={() => void run("resume", async expected => { await api("/api/whatsapp/resume", { method: "POST", body: "{}" }); await refresh(expected); })}>{busy === "resume" ? sw("whatsapp.resuming") : sw("whatsapp.resume")}</button>}
      <button type="button" data-channel-recovery={attention || undefined} className={buttonClass} disabled={Boolean(busy)} onClick={() => void run("status", refresh)}>{sw("whatsapp.refresh")}</button>
      {canUnlink && !confirmUnlink && <button type="button" className={`${buttonClass} text-danger`} disabled={off} onClick={() => setConfirmUnlink(true)}>{sw("whatsapp.unlink")}</button>}
    </div>
    {confirmUnlink && <div role="alertdialog" data-box-exempt="inline confirm inside a section" aria-label={sw("whatsapp.unlink")} className="mt-2 rounded-lg bg-inset p-3 text-[12px] text-ink">
      <p>{copy.unlinkConfirm}</p>
      <div className="mt-2 flex gap-2">
        <button type="button" className={`${buttonClass} text-danger`} disabled={off} onClick={() => void run("unlink", async expected => { await api("/api/whatsapp/unlink", { method: "POST", body: "{}" }); setConfirmUnlink(false); await refresh(expected); })}>{busy === "unlink" ? sw("whatsapp.unlinking") : sw("whatsapp.unlinkYes")}</button>
        <button type="button" className={buttonClass} onClick={() => setConfirmUnlink(false)}>{sw("whatsapp.cancel")}</button>
      </div>
    </div>}

    {status?.linked && settings && <>
      <WhatsAppOption slot="whatsapp-mode" rows={rows}>
        {rows ? <SetRow title={sw("whatsapp.mode.title")} actions={modeChoices} /> : <>
          <h4 className="mt-5 text-[13px] font-medium text-ink">{sw("whatsapp.mode.title")}</h4>{modeChoices}
        </>}
      </WhatsAppOption>
      {!piped && <p className="text-[12px] text-ink-secondary">{sw("whatsapp.mode.help")}</p>}

      {settings.mode === "contacts" && <>
        <InAdvanced slot="allow-lists"><div className="rounded-xl bg-card p-4">
        <h4 className="mt-5 text-[13px] font-medium text-ink">{sw("whatsapp.allow.title")}</h4>
        {settings.allowFrom.length === 0 ? <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.allow.empty")}</p> :
          <ul className="mt-1 space-y-1">{settings.allowFrom.map(n => <li key={n} className="flex items-center justify-between gap-2 text-[12px] text-ink">
            <span>+{n}</span><button type="button" className={buttonClass} disabled={off} aria-label={sw("whatsapp.allow.remove", { number: `+${n}` })}
              onClick={() => void saveSettings({ allowFrom: settings.allowFrom.filter(x => x !== n) })}>×</button></li>)}</ul>}
        <label className="mt-2 block text-[12px] text-ink-secondary">{sw("whatsapp.allow.label")}
          <input name="whatsapp-allow" data-setting-control="whatsapp-allow-heading" type="tel" inputMode="numeric" autoComplete="off" maxLength={24} value={allowInput} disabled={off} onChange={e => setAllowInput(e.target.value)} className={inputClass} /></label>
        {allowError && <p role="alert" className="mt-1 text-[12px] text-warning">{sw("whatsapp.allow.invalid")}</p>}
        <button type="button" className={`${buttonClass} mt-2`} disabled={off || !allowInput.trim() || settings.allowFrom.length >= 200} onClick={addAllow}>{sw("whatsapp.allow.add")}</button>
        {settings.allowFrom.length >= 200 && <p className="mt-1 text-[12px] text-warning">{sw("whatsapp.allow.full")}</p>}
        </div></InAdvanced>

        <WhatsAppOption slot="allow-lists" rows={rows}>
        <h4 className="mt-5 text-[13px] font-medium text-ink">{sw("whatsapp.pairing.title")}</h4>
        {status.pairing.length === 0 ? <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.pairing.none")}</p> : <>
          <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.pairing.help")}</p>
          <ul className="mt-2 space-y-3">{status.pairing.map(p => <li key={p.id} className="rounded-lg bg-inset p-3 text-[12px] text-ink">
            <p>{p.name ? sw("whatsapp.pairing.from", { who: p.name, number: p.number }) : sw("whatsapp.pairing.fromNoName", { number: p.number })}</p>
            <label className="mt-2 block text-ink-secondary">{sw("whatsapp.pairing.codeLabel")}
              <input name={`whatsapp-code-${p.id}`} autoComplete="off" spellCheck={false} maxLength={12} value={codes[p.id] ?? ""} disabled={off} className={inputClass}
                onChange={e => setCodes(c => ({ ...c, [p.id]: e.target.value.trim().toUpperCase() }))} /></label>
            <label className="mt-2 block text-ink-secondary">{sw("whatsapp.pairing.approveAs")}
              <select name={`whatsapp-person-${p.id}`} value={personFor[p.id] ?? ""} disabled={off} className={inputClass} onChange={e => setPersonFor(c => ({ ...c, [p.id]: e.target.value }))}>
                <option value="">{sw("whatsapp.pairing.newPerson")}</option>{people.map(x => <option key={x.personId} value={x.personId}>{x.label}</option>)}</select></label>
            <div className="mt-2 flex gap-2">
              <button type="button" className={primaryClass} disabled={off || !codes[p.id]} onClick={() => void run("approve", async expected => {
                await api("/api/whatsapp/approve", { method: "POST", body: JSON.stringify({ code: codes[p.id], ...(personFor[p.id] ? { personId: personFor[p.id] } : {}) }) });
                setCodes(c => ({ ...c, [p.id]: "" })); await refresh(expected); if (mounted.current) setNotice(sw("whatsapp.pairing.approved"));
              })}>{sw("whatsapp.pairing.confirm")}</button>
              <button type="button" className={buttonClass} disabled={off || !codes[p.id]} onClick={() => void run("dismiss", async expected => {
                await api("/api/whatsapp/dismiss", { method: "POST", body: JSON.stringify({ code: codes[p.id] }) });
                setCodes(c => ({ ...c, [p.id]: "" })); await refresh(expected); if (mounted.current) setNotice(sw("whatsapp.pairing.dismissed"));
              })}>{sw("whatsapp.pairing.dismiss")}</button>
            </div></li>)}</ul></>}
        </WhatsAppOption>
      </>}

      <InAdvanced slot="whatsapp-groups"><div className="rounded-xl bg-card p-4">
      <h4 className="mt-5 text-[13px] font-medium text-ink">{sw("whatsapp.groups.title")}</h4>
      <p className="mt-1 text-[12px] text-ink-secondary">{sw("whatsapp.groups.help")}</p>
      <label className={checkClass}><input type="checkbox" data-setting-control="whatsapp-groups-heading" checked={settings.groups.policy === "allowlist"} disabled={off}
        onChange={e => void setGroups_({ policy: e.target.checked ? "allowlist" : "disabled" })} />{sw("whatsapp.groups.enable")}</label>
      {settings.groups.policy === "allowlist" && <>
        <label className="block text-[12px] text-ink-secondary">{sw("whatsapp.groups.senders")}
          <select name="whatsapp-senders" value={settings.groups.senders} disabled={off} className={inputClass} onChange={e => void setGroups_({ senders: e.target.value as "members" | "allowlist" })}>
            <option value="members">{sw("whatsapp.groups.sendersMembers")}</option><option value="allowlist">{sw("whatsapp.groups.sendersAllowlist")}</option></select></label>
        <button type="button" className={`${buttonClass} mt-2`} disabled={off} onClick={() => void run("groups", async () => {
          const res = await api("/api/whatsapp/groups") as { groups?: Array<{ jid?: unknown; name?: unknown }> };
          setGroups((res.groups ?? []).filter(g => typeof g.jid === "string").map(g => ({ jid: String(g.jid), name: typeof g.name === "string" && g.name ? g.name : String(g.jid) })));
        })}>{busy === "groups" ? sw("whatsapp.groups.loading") : sw("whatsapp.groups.load")}</button>
        {groups && groups.length === 0 && shownGroups.length === 0 && <p className="mt-2 text-[12px] text-ink-secondary">{sw("whatsapp.groups.none")}</p>}
        <ul className="mt-2 space-y-2">{shownGroups.map(g => <li key={g.jid} className="rounded-lg bg-inset p-3 text-[12px] text-ink">
          <label className={checkClass}><input type="checkbox" checked={Boolean(g.entry)} disabled={off || (!g.entry && settings.groups.allow.length >= 50)} onChange={e => toggleGroup(g, e.target.checked)} />{sw("whatsapp.groups.use", { name: g.name })}</label>
          {g.entry && <label className="block text-ink-secondary">{sw("whatsapp.groups.activation", { name: g.name })}
            <select value={g.entry.activation} disabled={off} className={inputClass} onChange={e => void setActivation(g.jid, e.target.value as "mention" | "always")}>
              <option value="mention">{sw("whatsapp.groups.mention")}</option><option value="always">{sw("whatsapp.groups.always")}</option></select></label>}
        </li>)}</ul>
        {settings.groups.allow.length >= 50 && <p className="mt-1 text-[12px] text-warning">{sw("whatsapp.groups.full")}</p>}
      </>}
      </div></InAdvanced>

      <WhatsAppOption slot="whatsapp-options" rows={rows}>
        {rows ? <>
          <SetRow title={sw("whatsapp.options.receipts")} actions={<Switch className="settings-switch" aria-label={sw("whatsapp.options.receipts")}
            checked={settings.readReceipts} disabled={off} onClick={() => void saveSettings({ readReceipts: !settings.readReceipts })} />} />
          <SetRow title={sw("whatsapp.options.quote")} actions={quotes} />
        </> : <>
          <h4 className="mt-5 text-[13px] font-medium text-ink">{sw("whatsapp.options.title")}</h4>
          <label className={checkClass}><input type="checkbox" checked={settings.readReceipts} disabled={off} onChange={e => void saveSettings({ readReceipts: e.target.checked })} />{sw("whatsapp.options.receipts")}</label>
          <label className="block text-[12px] text-ink-secondary">{sw("whatsapp.options.quote")}{quotes}</label>
        </>}
      </WhatsAppOption>
    </>}

    </SetupArea>
    {(status?.pending ?? 0) > 0 && <p role="status" className="mt-3 text-[12px] text-ink-secondary">{sw("whatsapp.status.pending")}</p>}
    <WhatsAppOption slot="whatsapp-warnings" rows={rows}>
      {(status?.uncertain ?? 0) > 0 && <p role="alert" className="mt-2 text-[12px] text-warning">{sw("whatsapp.status.uncertain")}</p>}
      {(status?.rejected ?? 0) > 0 && <p role="alert" className="mt-2 text-[12px] text-warning">{sw("whatsapp.status.rejected")}</p>}
      {(status?.needsReview ?? 0) > 0 && <p role="alert" className="mt-2 text-[12px] text-warning">{sw("whatsapp.status.needsReview")}</p>}
      {ingressWriteFailed && <p role="alert" className="mt-2 text-[12px] text-warning">{sw("whatsapp.status.ingress")}</p>}
    </WhatsAppOption>
    {status?.catchUpTruncated && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{sw("whatsapp.status.catchUp")}</p>}
    <WhatsAppOption slot="whatsapp-feedback" rows={rows}>
      {refreshError && error !== sw("whatsapp.error.status") && <p role="alert" className="mt-2 text-[12px] text-warning">{sw("whatsapp.error.refreshFailed")}</p>}
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      {notice && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{notice}</p>}
    </WhatsAppOption>
    {piped && <HowThisWorks id="whatsapp-how-this-works" mode={mode}><WhatsAppHowThisWorks copy={copy} /></HowThisWorks>}
  </section>;
}
