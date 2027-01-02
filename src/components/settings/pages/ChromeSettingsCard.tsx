// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink } from "lucide-react";
import icon from "../../../../extensions/murage-browser/icons/icon128.png";
import { readChromeSettings, rememberChromeOffer, useChromeOffer, type ChromeSettingsStatus } from "@/lib/chrome-settings";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { api } from "@/state/store";
import { Button } from "../../ui/Button";
import { Select } from "../../ui/Field";
import { Notice } from "../../ui/Notice";
import { SetRow } from "../SettingRows";
import { Anchor } from "../../SettingsAnchor";

export function ChromeSettingsCard({ children }: { children: (steps: React.ReactNode) => React.ReactNode }) {
  const preference = useChromeOffer();
  const [status, setStatus] = useState<ChromeSettingsStatus>();
  const [opened, setOpened] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [browser, setBrowser] = useState<"chrome" | "edge" | "brave">("chrome");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const refresh = useRef<() => void>(() => {});
  const lower = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let active = true;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const next = await readChromeSettings();
        if (active) setStatus(next);
      } catch {
        if (active) setStatus(undefined);
      } finally { reading = false; }
    };
    refresh.current = () => { void read(); };
    void read();
    const timer = window.setInterval(read, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  const act = async (action: "open-store" | "connect") => {
    setPending(true);
    setError("");
    try {
      await api("/api/browser-extension/setup", { method: "POST", body: JSON.stringify(action === "connect" ? { action, browser } : { action }) });
      if (action === "open-store") setOpened(true);
      else {
        setConnecting(true);
        refresh.current();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : sw("settings.chrome.failed"));
    } finally { setPending(false); }
  };

  const added = preference === "added";
  const hero = status && !status.connected && !added && preference !== "dismissed" && status.storeUrl;
  const connect = status && !status.connected && added && !connecting;
  const addButton = (primary = false) => <Button kind={primary ? "primary" : "secondary"} icon={ExternalLink} disabled={pending}
    onClick={() => void act("open-store")}>{sw("settings.chrome.add")}</Button>;
  const markAdded = <Button kind="quiet" onClick={() => { rememberChromeOffer("added"); lower.current?.focus(); }}>{sw("settings.chrome.markAdded")}</Button>;
  const errorLine = error && <p role="alert" className="text-[13px] text-danger">{error}</p>;
  const steps = <div className="divide-y divide-hairline/40">
    <h2 tabIndex={-1} ref={lower} className="px-4 pt-2 text-[13px] font-medium">{sw("settings.chrome.name")}</h2>
    <SetRow title={sw("settings.chrome.add")} mark={<span className="grid size-7 place-items-center rounded-full bg-control text-[13px]">1</span>}
      actions={<>
        {status?.storeUrl && !status.connected && !added && !hero && addButton()}
        {status && !status.connected && !added && !hero && markAdded}
      </>} />
    <SetRow title={sw("settings.chrome.connect")} mark={<span className="grid size-7 place-items-center rounded-full bg-control text-[13px]">2</span>}
      text={connect ? sw("settings.chrome.pick") : undefined}
      actions={<>
        {(connect || connecting) && <Select label={sw("settings.chrome.pick")} value={browser} disabled={pending}
          onChange={event => setBrowser(event.target.value as typeof browser)}>
          <option value="chrome">Chrome</option><option value="edge">Edge</option><option value="brave">Brave</option>
        </Select>}
        {status?.connected && <Button kind="quiet" onClick={() => refresh.current()}>{sw("settings.chrome.check")}</Button>}
      </>}>
        {!hero && !connect && errorLine}
    </SetRow>
  </div>;

  return <>
    <Anchor id="browser-extension-heading" settingControl="browser-extension-heading">
    {hero ? <section aria-label={sw("settings.chrome.name")} className="lk-card flex items-start gap-3 p-5">
      <img src={icon} width={44} height={44} alt="" className="size-11 shrink-0 rounded-lg" />
      <div className="min-w-0 space-y-3">
        <h2 className="text-lg font-semibold text-ink">{sw("settings.chrome.title")}</h2>
        <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.body")}</p>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink">
          {(["sites", "asks", "payments"] as const).map(item => <li key={item} className="flex items-start gap-2"><Check aria-hidden="true" size={14} className="mt-0.5 shrink-0 text-success" />{sw(`settings.chrome.${item}`)}</li>)}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          {addButton(true)}
          <Button kind="quiet" onClick={() => { rememberChromeOffer("dismissed"); lower.current?.focus(); }}>{sw("settings.chrome.dismiss")}</Button>
        </div>
        {opened && <div className="flex flex-wrap items-center gap-2">
          <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.storeOpened")}</p>{markAdded}
        </div>}
        {errorLine}
        <p className="text-[13px] text-ink-secondary">{sw("settings.chrome.builtin")}</p>
      </div>
    </section> : <Notice tone={status?.connected ? "ok" : undefined}
      title={sw(status?.connected ? "settings.chrome.connected" : connecting ? "settings.chrome.openExtension"
        : connect ? "settings.chrome.added" : status ? "settings.chrome.builtin" : "settings.chrome.unknown")}
      action={<>
        {connect && <Button kind="primary" disabled={pending} onClick={() => void act("connect")}>{sw("settings.chrome.connect")}</Button>}
        {connecting && !status?.connected && <Button kind="quiet" disabled={pending} onClick={() => void act("connect")}>{sw("settings.chrome.connect")}</Button>}
        {added && status?.storeUrl && <Button kind="quiet" icon={ExternalLink} disabled={pending} onClick={() => void act("open-store")}>{t("browserExt.setup.step1.store")}</Button>}
      </>}>
      {connect && errorLine}
    </Notice>}

    </Anchor>
    {children(steps)}
  </>;
}
