// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Phone and other devices, redrawn (settings-page-2 DESIGN.md sections 2 and 6, pictures 03 to 06): what is true now with
// the one main action, your devices, the three ways a device connects, and the rare parts under More. CompanionSection
// decides who gets it and holds what was asked; every action here is the one today's page has, with the same questions.
import { useEffect, useRef, useState } from "react";
import { Bell, Check, Circle, Clock, Copy, Globe, HardDrive, House, Laptop, Link2, MessageCircle, MonitorSmartphone, Moon, Plus, RefreshCw, Smartphone, TriangleAlert, X } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import appleDe from "@/assets/stores/appstore-de-de.svg";
import appleEn from "@/assets/stores/appstore-en-us.svg";
import playDe from "@/assets/stores/googleplay-de.png";
import playEn from "@/assets/stores/googleplay-en.png";
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { keepAwakeOffer } from "@/lib/keep-awake";
import { tailnetHttpsHelp } from "@/lib/tailnet-https";
import { TAILSCALE_SERVE_GUIDE, agoWords, causeWords, phoneAccessView } from "@/lib/phone-access-view";
import { api, useStore } from "@/state/store";
import { useRelativeNow } from "@/lib/relative-now";
import { useCopyFeedback } from "@/lib/copy-text";
import { companionDoorUrl, PairingGuidance, PhoneSetupFlowView, type CompanionBridge, type CompanionRemovalStatus, type CompanionState, type PhoneDevice, type PhoneSetupController } from "./PhoneSetupFlow";
import { LanPairing } from "./LanPairing";
import { PhonePreviewSwitches, previewFlagOn, type PhoneOfferAnswer } from "./PhonePreviewSwitches";
import { ReplaceOldDevice } from "./ReplaceOldDevice";
import { SavedSwitch, SetFold, SetGroup, SetRow, landing, type SetRowProps } from "./settings/SettingRows";
import { SavedMark, useSaved } from "./settings/SavedMark";
import { StateBlock } from "./settings/StateBlock";
import { RemovalPendingNote, RevokeDeviceConfirm, ShareAskRow, shareAskRowVisible } from "./CompanionSection";
import { useStartup } from "./StartupSettings";
import { Button } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";
import type { SettingsMode } from "@/lib/settings-mode";

/** The rows a link or a search result can name (lib/settings-card-registry.ts). */
export const PHONE_ROWS = { link: "phone-secure-link", wifi: "phone-wifi-pairing", awake: "phone-keep-awake", workAwake: "phone-work-awake", tools: "phone-tools-heading" } as const;

export interface PhonePageProps {
  c: PhoneSetupController;
  state: CompanionState;
  arrival?: string | null;
  mode?: SettingsMode;
  settingsPage?: "phone" | "computers";
  /** The main switch: on asks first, off is at once. */
  onTurnOn: () => void;
  onTurnOff: () => void;
  onAskLink: () => void;
  openCode: () => void;
  hosted: { open: boolean; start: () => void; close: () => void };
  revoking: string | null;
  onRevoking: (id: string | null) => void;
  onRemove: (id: string) => void;
  onCheckRemoval: (id: string) => void;
  removals: Record<string, CompanionRemovalStatus>;
  shareAskOffered: boolean | null;
  onOfferAnswer: (answer: PhoneOfferAnswer | null) => void;
  accountActionError: string | null;
}

const storeBadge = "h-10 w-32 object-contain";

export function CompanionIntro({ computers, compact }: { computers: boolean; compact: boolean }) {
  const tiles = computers ? [[Laptop, "same"], [HardDrive, "work"], [Globe, "away"]] as const
    : [[MessageCircle, "pocket"], [Bell, "answer"], [HardDrive, "stays"]] as const;
  return <div className="grid gap-2 min-[901px]:grid-cols-3">
    {tiles.map(([Icon, name]) => <div key={name} className="lk-card min-w-0 bg-control/35 p-3 text-[13px]">
      <Icon aria-hidden="true" size={19} className="mb-1.5 text-ink-secondary" />
      <p className="font-semibold text-ink">{sw(`settings.devices.tile.${name}.title`)}</p>
      {!compact && <p className="mt-1 text-ink-secondary">{sw(`settings.devices.tile.${name}.body`)}</p>}
    </div>)}
  </div>;
}

export function PhoneStores() {
  const german = localeCode() === "de";
  const stores = [
    ["appStore", "https://apps.apple.com/us/app/murage/id6819307142", <img src={german ? appleDe : appleEn} alt={sw("settings.devices.store.appStore")} className={storeBadge} />],
    ["googlePlay", "https://play.google.com/store/apps/details?id=com.murage.mobile", <img src={german ? playDe : playEn} alt={sw("settings.devices.store.googlePlay")} className={storeBadge} />],
  ] as const;
  return <div className="flex flex-wrap gap-4 ps-12">
    {stores.map(([name, address, badge]) => <div key={name} className="flex min-w-0 flex-wrap items-center gap-2">
      <a href={address} target="_blank" rel="noopener noreferrer"
        className="inline-flex min-h-11 items-center rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
        {badge}
      </a>
      <span className="rounded bg-white p-1" aria-hidden="true"><QRCodeSVG value={address} size={80} level="M" marginSize={4} /></span>
    </div>)}
  </div>;
}

function CopyWords({ value, label }: { value: string; label: string }) {
  const { mark, copy } = useCopyFeedback();
  return <Button icon={mark === "copied" ? Check : mark === "failed" ? X : Copy} onClick={() => void copy(value)}>{mark === "failed" ? t("copy.failed") : label}</Button>;
}

/** Sends one change and answers whether the computer now really has it. */
async function written(c: PhoneSetupController, call: (companion: CompanionBridge) => Promise<CompanionState>, has: (state: CompanionState) => boolean): Promise<boolean> {
  let done = false;
  await c.act(async (companion) => {
    const next = await call(companion);
    done = has(next);
    return next;
  });
  return done;
}

export function PhonePage(props: PhonePageProps) {
  const { c, state, arrival, hosted, settingsPage, mode } = props;
  const computers = settingsPage === "computers";
  const codeButton = sw(settingsPage ? "settings.devices.showCode" : "settings.phone.add");
  const remote = c.remoteAccess;
  const doorUrl = companionDoorUrl(c.browserDoor);
  const wifi = state.lanPairing?.mode === "lan";
  const view = phoneAccessView({ enabled: state.enabled, error: state.error, devices: state.devices.length, browser: Boolean(doorUrl), remote, wifi, hosted: c.hostedReady });
  const on = state.enabled && !state.error;
  const compact = !computers && mode === "simple";
  const ready = on && (remote.on || wifi);
  const shortSteps = compact && !ready;
  const now = useRelativeNow();
  const ago = (at: number) => agoWords(at, now, localeCode());
  const lastSeen = settingsPage && on ? state.devices.reduce<PhoneDevice | undefined>((latest, device) =>
    device.lastSeenAt > (latest?.lastSeenAt ?? 0) ? device : latest, undefined) : undefined;
  const pairing = state.pairing;

  // The code stands in the state block's place while a device is being added: from the press until Done, or until the
  // code is used or runs out.
  const [adding, setAdding] = useState(false);
  const hadCode = useRef(false);
  useEffect(() => {
    if (pairing) { hadCode.current = true; setAdding(true); }
    // While a new code is being made there is none for a moment: the card stays.
    else if (hadCode.current && !c.busy) { hadCode.current = false; setAdding(false); }
  }, [pairing, c.busy]);
  const add = on && (adding || Boolean(pairing));
  const startAdding = () => { setAdding(true); props.openCode(); };
  const done = () => { hadCode.current = false; setAdding(false); c.dismissLan(); c.cancel(); };
  // The card with the code is gone: the keyboard goes back to the button that opens it.
  const page = useRef<HTMLDivElement>(null), wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !add && (!document.activeElement || document.activeElement === document.body)) {
      (page.current?.querySelector<HTMLElement>("[data-pairing-code]") ?? page.current?.querySelector<HTMLElement>("[data-state-block] [data-setting-control]"))?.focus();
    }
    wasAdding.current = add;
  }, [add]);

  // The share and ask row on a device follows this computer's answer, so the page asks for it itself: the switches that
  // also ask sit in a closed fold.
  const [offer, setOffer] = useState<PhoneOfferAnswer | null>(null);
  const report = useRef(props.onOfferAnswer);
  report.current = props.onOfferAnswer;
  const answered = (answer: PhoneOfferAnswer | null) => { setOffer(answer); report.current(answer); };
  useEffect(() => {
    let live = true;
    void (api("/api/phones/offered") as Promise<PhoneOfferAnswer>).then((answer) => { if (live) answered(answer); }, () => undefined);
    return () => { live = false; };
  }, []);
  const tools = offer && [previewFlagOn("phoneTools", offer), previewFlagOn("phoneShareAsk", offer)];

  const trouble = c.error && (
    <div role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-ink [font:var(--lk-t-meta)]">
      <TriangleAlert aria-hidden="true" className="lk-ico text-warning" /><span dir="auto" className="min-w-0">{c.error}</span>
      {c.pairingCloseFailed && <Button onClick={c.retryPairingClose}>{t("gatewayBusy.tryAgain")}</Button>}
    </div>
  );
  const signIn = !computers && c.account?.requiresSignIn && (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <Button disabled={c.busy || c.accountBusy} onClick={hosted.start}>{sw("settings.phone.signInPair")}</Button>
      {props.accountActionError && <span role="alert" className="text-ink [font:var(--lk-t-meta)]">{props.accountActionError}</span>}
    </div>
  );
  const showCode = (inStep: boolean) => <Button kind={inStep || !view.tone ? "primary" : "quiet"}
    {...(inStep || !view.tone ? landing("companion-heading") : {})} data-pairing-code={inStep ? "" : undefined}
    icon={inStep ? undefined : Plus} disabled={c.busy || c.accountBusy} onClick={startAdding}>{codeButton}</Button>;
  const steps: (Pick<SetRowProps, "title" | "text" | "actions" | "children"> & { ready?: boolean })[] = computers ? [
    { title: sw("settings.devices.laptop.code"), actions: state.enabled && !add && showCode(true) },
    { title: sw("settings.devices.laptop.open"), text: <>
      <span>{sw("settings.devices.laptop.openBody")}</span>
      {doorUrl && <span data-copy-value="address" className="block font-mono">{doorUrl}</span>}
    </> },
    { title: sw("settings.devices.laptop.type"), text: `${sw("settings.devices.laptop.typeBody")} ${t("ux.face-g6b.pair.limits")}` },
  ] : [
    { title: sw("settings.devices.install.step"), text: !shortSteps && sw("settings.devices.install.body"), children: <PhoneStores /> },
    { title: sw(ready ? "settings.devices.phone.reachReady" : "settings.devices.phone.reach"),
      text: !shortSteps && sw(wifi ? "settings.phone.wifiOn" : ready ? "settings.devices.phone.reachReadyBody" : "settings.devices.phone.reachBody"),
      ready, actions: !ready && !add && <Button disabled={c.busy} onClick={state.enabled ? props.onAskLink : props.onTurnOn}>{sw("settings.devices.turnOn")}</Button> },
    { title: sw("settings.devices.phone.scan"), text: !shortSteps && sw("settings.devices.phone.scanBody"), actions: state.enabled && !add && showCode(true) },
    { title: sw("settings.devices.phone.write"), text: !shortSteps && sw("settings.devices.phone.writeBody") },
  ];

  return (
    <div ref={page} data-phone-page="" className="flex min-w-0 flex-col gap-5">
      {settingsPage && !add && !hosted.open && <CompanionIntro computers={computers} compact={shortSteps} />}
      {!computers && hosted.open ? (
        <div className="lk-card p-4">
          <PhoneSetupFlowView controller={{ ...c, cancel: () => { c.cancel(); hosted.close(); } }} variant="settings" onComplete={hosted.close} />
        </div>
      ) : add ? (
        <AddDevice computers={computers} c={c} state={state} doorUrl={doorUrl} app={remote.on || wifi} onCode={props.openCode} onDone={done}>
          {trouble}{signIn}
        </AddDevice>
      ) : (
        <StateBlock
          tone={view.tone ?? (settingsPage && ready ? "ok" : undefined)} icon={view.tone ? TriangleAlert : computers ? Laptop : Smartphone} title={view.title}
          text={settingsPage && compact && !state.enabled ? undefined : view.text} remedy={view.remedy}
          toggle={{ label: sw("settings.phone.switch"), word: sw(state.enabled ? "settings.phone.on" : "settings.phone.off"), checked: state.enabled, disabled: c.busy, onChange: (next) => (next ? props.onTurnOn() : props.onTurnOff()) }}
          primary={!state.enabled ? <Button kind="primary" {...landing("companion-heading")} disabled={c.busy} onClick={props.onTurnOn}>{sw("settings.phone.turnOn")}</Button>
            : view.tone ? <Button kind="primary" {...landing("companion-heading")} icon={RefreshCw} disabled={c.busy} onClick={c.refreshTailscale}>{t("phone.removal.checkAgain")}</Button>
              : settingsPage ? undefined : showCode(false)}
          second={view.tone === "warn" ? <>
            <Button onClick={() => { window.open(TAILSCALE_SERVE_GUIDE, "_blank", "noopener,noreferrer"); }}>{sw("settings.phone.guide")}</Button>
            {!settingsPage && showCode(false)}
          </> : undefined}
          hint={!settingsPage ? !state.enabled ? sw("settings.phone.turnOnHint") : view.tone ? undefined : sw("settings.phone.addHint") : undefined}
        >
          {lastSeen && <p dir="auto" className="text-ink-secondary [font:var(--lk-t-meta)]">
            {lastSeen.name} · {sw("settings.phone.addedSeen", { added: ago(lastSeen.createdAt), seen: ago(lastSeen.lastSeenAt) })}
          </p>}
          {view.cause === "noCertificates" && view.tone && <SecureLinkSteps url={tailnetHttpsHelp(remote)?.url} />}
          {trouble}{signIn}
        </StateBlock>
      )}

      {settingsPage && (!add || computers || !compact) && <>
        <SetGroup title={sw(computers ? "settings.devices.laptop.title" : "settings.devices.install.title")}>
          <ol className="divide-y divide-hairline/40">
            {steps.map(({ title, text, actions, children, ready }, index) => <li key={index} aria-label={title}>
              <SetRow title={title} text={text} actions={actions} mark={<span aria-hidden="true" className="grid w-9 shrink-0 place-items-center">
                <span className={`grid size-6 place-items-center rounded-full text-xs ${ready ? "bg-success/10 text-success" : "border border-ink-secondary text-ink-secondary"}`}>{ready ? <Check size={14} /> : index + 1}</span>
              </span>}>
                {children}
              </SetRow>
            </li>)}
          </ol>
        </SetGroup>
      </>}

      <Devices {...props} on={on} ago={ago} />

      {(state.enabled || settingsPage) && <Ways {...props} view={view} browser={Boolean(doorUrl)} adding={add} />}

      {!computers && <SetGroup title={sw("settings.phone.more")}>
        <SetFold title={sw("settings.howThisWorks")} value={sw("settings.phone.howCount")}>
          <div className="flex flex-col gap-2 text-ink-secondary [font:var(--lk-t-body)]">
            {(["code", "ways", "app", "lid"] as const).map((line) => <p key={line} dir="auto">{sw(`settings.phone.how.${line}`)}</p>)}
          </div>
        </SetFold>
        <SetFold title={sw("settings.phone.new")} value={tools ? sw(tools[0] && tools[1] ? "settings.phone.newBothOn" : tools[0] ? "settings.phone.newTools" : tools[1] ? "settings.phone.newShare" : "settings.phone.newBothOff") : undefined} holds={[PHONE_ROWS.tools]} arrival={arrival}>
          <div id={PHONE_ROWS.tools}><PhonePreviewSwitches onAnswer={answered} mode="advanced" /></div>
        </SetFold>
        {on && (
          <SetFold title={sw("settings.phone.address")}>
            <div className="flex flex-col gap-3 text-ink-secondary [font:var(--lk-t-body)]">
              {doorUrl
                ? <div className="flex flex-wrap items-center gap-3"><a href={doorUrl} data-copy-value="address" target="_blank" rel="noreferrer" className="min-w-0 flex-1 break-all font-mono text-ink hover:underline">{doorUrl}</a><CopyWords value={doorUrl} label={sw("settings.phone.copyAddress")} /></div>
                : <p>{sw("settings.phone.noAddress")}</p>}
              <ul className="flex flex-col gap-1">
                {([["running", true], ["address", Boolean(doorUrl)], ["link", remote.on]] as const).map(([step, ready]) => (
                  <li key={step} className="flex items-center gap-2">{ready ? <Check aria-hidden="true" className="lk-ico text-success" /> : <Circle aria-hidden="true" className="lk-ico" />}<span>{sw(`settings.phone.step.${step}.${ready ? "yes" : "no"}`)}</span></li>
                ))}
              </ul>
              {remote.on && <p>{sw("settings.phone.linkNote")}</p>}
              <div className="flex flex-wrap gap-2">
                <Button icon={RefreshCw} disabled={c.busy} onClick={c.refreshTailscale}>{t("phone.removal.checkAgain")}</Button>
                <Button onClick={() => { window.open(TAILSCALE_SERVE_GUIDE, "_blank", "noopener,noreferrer"); }}>{sw("settings.phone.guide")}</Button>
              </div>
            </div>
          </SetFold>
        )}
      </SetGroup>}
    </div>
  );
}

function SecureLinkSteps({ url }: { url?: string }) {
  if (!url) return null;
  return (
    <div className="mt-3 text-ink [font:var(--lk-t-body)]">
      <h3 className="font-semibold">{sw("settings.phone.https.title")}</h3>
      <ol className="mt-1 list-decimal ps-5">{[1, 2, 3, 4].map((step) => <li key={step} dir="auto">{sw(`settings.phone.https.${step}`)}</li>)}</ol>
      <a href={url} target="_blank" rel="noreferrer" className="mt-1 inline-block underline underline-offset-2">{sw("settings.phone.https.open")}</a>
    </div>
  );
}

function AddDevice({ c, state, doorUrl, app, computers, onCode, onDone, children }: { computers: boolean; c: PhoneSetupController; state: CompanionState; doorUrl: string | null; app: boolean; onCode: () => void; onDone: () => void; children: React.ReactNode }) {
  const pairing = state.pairing, link = c.browserLink;
  const lan = state.lanPairing;
  const account = state.tailnetLogin?.trim();
  const heading = useRef<HTMLHeadingElement>(null);
  // The button that opened this is gone: the keyboard starts at the card's title.
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const [before, after] = sw("settings.phone.code.typeAt", { address: "\u0000" }).split("\u0000");
  return (
    <section aria-label={sw("settings.phone.add")} className="lk-card">
      <div className="flex flex-wrap items-start gap-5 p-4">
        {!computers && link && pairing && <div role="img" className="rounded-2xl bg-white p-2.5" aria-label={sw("settings.phone.code.qr")}><QRCodeSVG value={link} size={128} level="M" /></div>}
        <div className="min-w-[min(260px,100%)] flex-1 basis-0">
          <h2 ref={heading} tabIndex={-1} className="text-ink outline-none [font:var(--lk-t-title)]">{sw(!computers && link && pairing ? "settings.phone.code.title" : pairing ? "settings.phone.code.typeTitle" : computers ? "settings.devices.laptop.title" : "settings.phone.add")}</h2>
          {pairing ? <>
            {!computers && <PairingGuidance />}
            {!computers && link && <p className="text-ink-secondary [font:var(--lk-t-body)]">{sw(app ? "settings.phone.code.scanApp" : "settings.phone.code.scanCamera")}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-mono text-[26px] font-semibold leading-9 tracking-[0.12em] text-ink">{pairing.code}</span>
              <span className="flex items-center gap-1.5 text-ink-secondary [font:var(--lk-t-meta)]"><Clock aria-hidden="true" className="lk-ico" />{sw("settings.phone.code.until", { time: new Date(pairing.expiresAt).toLocaleTimeString(localeCode(), { hour: "numeric", minute: "2-digit" }) })}</span>
            </div>
            <p dir="auto" className="mt-1 text-ink-secondary [font:var(--lk-t-body)]">
              {doorUrl ? computers
                ? <>{sw("settings.devices.laptop.address")} <span data-copy-value="address" className="break-all font-medium text-ink">{doorUrl}</span></>
                : <>{before}<span data-copy-value="address" className="break-all font-medium text-ink">{doorUrl}</span>{after}</>
                : sw("settings.phone.noAddress")}
            </p>
            {account && <p dir="auto" className="mt-1 text-ink-secondary [font:var(--lk-t-body)]">{sw("settings.phone.code.account", { account })}</p>}
          </> : c.busy && <p role="status" className="text-ink-secondary [font:var(--lk-t-body)]">{sw("settings.phone.code.making")}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {pairing ? <>
              {link && <CopyWords value={link} label={sw("settings.phone.code.copyLink")} />}
              <Button kind="quiet" disabled={c.busy} onClick={c.refreshCode}>{sw("settings.phone.code.new")}</Button>
            </> : <Button kind="primary" disabled={c.busy || c.accountBusy} onClick={onCode}>{sw("settings.phone.code.show")}</Button>}
            <Button kind="quiet" onClick={onDone}>{sw("settings.phone.code.done")}</Button>
          </div>
          {children}
          {pairing && <ReplaceOldDevice candidates={state.replaceCandidates ?? []} max={state.maxDevices} busy={c.busy} onReplace={(id) => void c.act((companion) => companion.revoke(id))} />}
        </div>
      </div>
      {lan && (
        <div className="border-t border-hairline/40">
          {/* The question stands in view while it waits for its answer, never inside a closed fold. */}
          {c.lanPrompt ? <LanPairing c={c} className="m-4" /> : (
            <SetFold title={sw("settings.phone.wifi.fold")}>
              {!lan.on && lan.note !== "narrowed" && <Button disabled={c.busy} onClick={c.useLocal}>{sw("settings.phone.wifi.pair")}</Button>}
              <LanPairing c={c} />
            </SetFold>
          )}
        </div>
      )}
    </section>
  );
}

function Devices(props: PhonePageProps & { on: boolean; ago: (at: number) => string }) {
  const { c, state, on, ago } = props;
  const connected = new Set(on ? state.connectedDeviceIds ?? [] : []);
  const awake = keepAwakeOffer(state, c.busy);
  const work = props.settingsPage !== "computers" && <WorkAwakeRow />;
  // Phone access names the devices only while it runs and answers: until then an empty list says nothing.
  if (!on) return (
    <SetGroup title={sw("settings.phone.devices")}>
      <EmptyState icon={MonitorSmartphone} title={sw(state.enabled ? "settings.phone.devicesUnread" : "settings.phone.devicesOff")} />
      {work}
    </SetGroup>
  );
  if (state.devices.length === 0) return (
    <SetGroup title={sw("settings.phone.devices")}>
      <EmptyState icon={MonitorSmartphone} title={sw("settings.phone.none")} text={sw("settings.phone.noneOn")} />
      {work}
    </SetGroup>
  );
  return (
    <SetGroup title={sw("settings.phone.devices")} aside={<Button kind="quiet" icon={RefreshCw} disabled={c.busy} onClick={() => void c.act((companion) => companion.state())}>{sw("settings.phone.refresh")}</Button>}>
      {state.devices.map((device) => <Device key={device.id} {...props} device={device} here={connected.has(device.id)} ago={ago} />)}
      {awake && (
        <SetRow id={PHONE_ROWS.awake} icon={Moon} title={sw("settings.phone.awake")} text={sw("settings.phone.awakeText")}
          actions={<SavedSwitch label={sw("settings.phone.awake")} control={PHONE_ROWS.awake} checked={awake.checked} disabled={awake.disabled} save={(next) => written(c, (companion) => companion.keepAwake(next), (after) => after.keepAwake === next)} />} />
      )}
      {work}
    </SetGroup>
  );
}

/** Beside the phone's own sleep switch, with or without a phone: bots work either way. */
function WorkAwakeRow() {
  const { state, bridge } = useStartup();
  if (!bridge || typeof state?.awakeForWork !== "boolean") return null;
  return <SetRow id={PHONE_ROWS.workAwake} icon={Moon} title={sw("settings.phone.workAwake")} text={sw("settings.phone.workAwakeText")}
    actions={<SavedSwitch label={sw("settings.phone.workAwake")} control={PHONE_ROWS.workAwake} checked={state.awakeForWork} disabled={!state.configurable} save={async (next) => (await bridge.update({ awakeForWork: next })).awakeForWork === next} />} />;
}

function Device({ c, device, here, ago, revoking, onRevoking, onRemove, onCheckRemoval, removals, shareAskOffered }: PhonePageProps & { device: PhoneDevice; here: boolean; ago: (at: number) => string }) {
  const view = sw("settings.phone.control");
  return (
    <div role="group" aria-label={device.name} className="divide-y divide-hairline/40">
      <SetRow icon={MonitorSmartphone} title={device.name}
        text={sw(here ? "settings.phone.addedHere" : "settings.phone.addedSeen", { added: ago(device.createdAt), seen: ago(device.lastSeenAt) })}
        value={here ? <span aria-hidden="true" className="block size-2 rounded-full bg-success" /> : undefined}
        actions={!device.removalPending && <Button kind="quiet" disabled={c.busy} aria-label={sw("settings.phone.removeName", { name: device.name })} onClick={() => onRevoking(device.id)}>{sw("settings.phone.remove")}</Button>}
      >
        {device.removalPending ? <RemovalPendingNote name={device.name} busy={c.busy} onRetry={() => onRemove(device.id)} status={removals[device.id] ?? null} onCheckAgain={() => onCheckRemoval(device.id)} />
          : revoking === device.id && <RevokeDeviceConfirm name={device.name} busy={c.busy} onCancel={() => onRevoking(null)} onConfirm={() => { onRevoking(null); onRemove(device.id); }} />}
      </SetRow>
      {!device.removalPending && (
        <SetRow under title={view}
          actions={<SavedSwitch label={`${view}: ${device.name}`} checked={device.cloudDesktopAccess} disabled={c.busy}
            save={(next) => written(c, (companion) => companion.cloudDesktop(device.id, next), (after) => after.devices.find((each) => each.id === device.id)?.cloudDesktopAccess === next)} />} />
      )}
      {!device.removalPending && shareAskRowVisible(shareAskOffered, device.shareAsk) && (
        <div className="bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-4 pb-3 ps-16 [&>div]:mt-0 [&>div]:border-t-0">
          <ShareAskRow name={device.name} shareAsk={device.shareAsk!} busy={c.busy} onChange={(allowed) => void c.act((companion) => companion.shareAsk(device.id, allowed))} />
        </div>
      )}
    </div>
  );
}

function Ways({ c, state, onAskLink, view, browser, adding, mode, settingsPage, arrival, onTurnOn: propsTurnOn }: PhonePageProps & { view: ReturnType<typeof phoneAccessView>; browser: boolean; adding: boolean }) {
  const { dispatch } = useStore();
  const remote = c.remoteAccess, lan = state.lanPairing;
  const link = useSaved();
  const setLink = (next: boolean) => written(c, (companion) => companion.remoteAccess(next), (after) => after.remoteAccess?.on === next);
  const atTop = Boolean(view.tone) && !adding;
  const why = view.cause && causeWords(view.cause, remote);
  const wifiOn = lan?.on === true;
  if (settingsPage) return <SetGroup title={sw("settings.devices.connection")}>
    <SetRow id={PHONE_ROWS.link} icon={Link2} title={sw(remote.on ? "settings.devices.awayOn" : "settings.devices.awayOff")}
      text={remote.on ? sw("settings.devices.tailscale") : atTop ? sw("settings.phone.linkSeeTop") : why ? `${why.text} ${sw("settings.state.whatToDo")} ${why.remedy}` : sw("settings.devices.tile.away.body")}
      actions={<><SavedMark saved={link} linger={2000} /><Button {...landing(PHONE_ROWS.link)} disabled={c.busy}
        onClick={() => remote.on ? void link.save(() => setLink(false)) : state.enabled ? onAskLink() : propsTurnOn()}>{sw(remote.on ? "settings.devices.turnOff" : "settings.devices.turnOn")}</Button></>}>
      {!remote.on && !atTop && view.cause === "noCertificates" && <SecureLinkSteps url={tailnetHttpsHelp(remote)?.url} />}
    </SetRow>
    {settingsPage === "computers" && <SetRow title={sw("settings.devices.connectionDetails")} icon={Smartphone}
      onOpen={() => dispatch({ type: "toggleAppSettings", open: true, section: "companion", anchor: PHONE_ROWS.link })} />}
    {settingsPage === "phone" && state.enabled && lan && <SetFold title={sw("settings.phone.wifi.fold")} holds={[PHONE_ROWS.wifi]} arrival={arrival} open={mode === "advanced" || Boolean(c.lanPrompt)}>
      <SetRow id={PHONE_ROWS.wifi} icon={House} title={sw("settings.phone.wifi")} text={sw(wifiOn ? "settings.phone.wifiOn" : "settings.phone.wifiOff")}
        actions={!wifiOn && atTop
          ? <Button {...landing(PHONE_ROWS.wifi)} disabled={c.busy} onClick={c.useLocal}>{sw("settings.phone.wifi.pair")}</Button>
          : <SavedSwitch label={sw("settings.phone.wifi")} control={PHONE_ROWS.wifi} checked={wifiOn} disabled={c.busy} onAsk={c.askWifi} save={(next) => written(c, (companion) => companion.lanPairing(next), (after) => after.lanPairing?.on === next)} />}>
        {!adding && !wifiOn && (c.lanPrompt || lan.note === "narrowed") && <LanPairing c={c} />}
      </SetRow>
    </SetFold>}
  </SetGroup>;
  return (
    <SetGroup title={sw("settings.phone.ways")}>
      <SetRow icon={Globe} title={sw("settings.phone.browser")} text={sw(browser ? "settings.phone.browserText" : "settings.phone.browserWait")} value={browser ? sw("settings.phone.working") : undefined} />
      <SetRow id={PHONE_ROWS.link} icon={Link2} title={sw("settings.phone.link")}
        text={remote.on ? sw("settings.phone.linkOn") : atTop ? sw("settings.phone.linkSeeTop") : why ? `${why.text} ${sw("settings.state.whatToDo")} ${why.remedy}` : sw("settings.phone.linkOff")}
        actions={<SavedSwitch label={sw("settings.phone.link")} control={PHONE_ROWS.link} checked={remote.on} disabled={c.busy} saved={link} onAsk={onAskLink} save={setLink} />}>
        {!remote.on && !atTop && view.cause === "noCertificates" && <SecureLinkSteps url={tailnetHttpsHelp(remote)?.url} />}
      </SetRow>
      {lan && (
        <SetRow id={PHONE_ROWS.wifi} icon={House} title={sw("settings.phone.wifi")} text={sw(wifiOn ? "settings.phone.wifiOn" : "settings.phone.wifiOff")}
          actions={!wifiOn && atTop
            ? <Button {...landing(PHONE_ROWS.wifi)} disabled={c.busy} onClick={c.useLocal}>{sw("settings.phone.wifi.pair")}</Button>
            : <SavedSwitch label={sw("settings.phone.wifi")} control={PHONE_ROWS.wifi} checked={wifiOn} disabled={c.busy} onAsk={c.askWifi} save={(next) => written(c, (companion) => companion.lanPairing(next), (after) => after.lanPairing?.on === next)} />}
        >
          {!adding && !wifiOn && (c.lanPrompt || lan.note === "narrowed") && <LanPairing c={c} />}
        </SetRow>
      )}
    </SetGroup>
  );
}
