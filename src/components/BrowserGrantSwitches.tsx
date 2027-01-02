// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-JOURNEY-1024 section 7 (owner: q1026-browser-offer; the stored grant and its route = server/browser-grant.ts, index.ts bot PATCH):
// under the Browser page of Settings, each bot gets ONE switch "Can use your browser" (= `chrome` on/off; unset shows Off). On names the
// screen beside it (section 0C), so the server stores the screen half with it. On the phone the server refuses On and its words show here.
import { useState } from "react";
import { sw } from "@/lib/settings-words";
import { api, useStore } from "@/state/store";
import { Switch } from "./SettingsPrimitives";

type GrantBot = { id: string; name: string; hidden?: boolean; chrome?: "on" | "off" };

export function BrowserGrantSwitch({ bot }: { bot: GrantBot }) {
  const [error, setError] = useState<string | null>(null);
  const on = bot.chrome === "on";
  const label = sw("settings.chrome.grant", { name: bot.name });
  const flip = async () => {
    setError(null);
    try {
      // The new value reaches the roster through the bot's live event, as every other write does.
      // Off works anywhere (the paired phone too): its own route, which can only write Off. On is the desktop app's PATCH.
      if (on) await api(`/api/bots/${bot.id}/browser-off`, { method: "POST" });
      else await api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ chrome: "on" }) });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <div className="flex items-center justify-between gap-4 py-2" data-testid={`browser-grant-${bot.id}`}>
      <div className="min-w-0">
        <div className="text-[13px] text-ink">{label}</div>
        <div className="mt-0.5 text-[11.5px] text-ink-secondary">
          {bot.chrome === undefined && <>{sw("settings.chrome.grantAsk", { name: bot.name })}{" "}</>}
          {sw("settings.chrome.grantScreen")}
        </div>
        {error && <div role="alert" className="mt-0.5 text-[11.5px] text-ink-secondary">{error}</div>}
      </div>
      <Switch className="settings-switch" checked={on} aria-label={label} onClick={() => void flip()} />
    </div>
  );
}

export function BrowserGrantSwitches() {
  const { state } = useStore();
  const bots = (state.bots as ReadonlyArray<GrantBot>).filter((bot) => !bot.hidden);
  if (!bots.length) return null;
  return <div className="mt-3 flex flex-col">{bots.map((bot) => <BrowserGrantSwitch key={bot.id} bot={bot} />)}</div>;
}
