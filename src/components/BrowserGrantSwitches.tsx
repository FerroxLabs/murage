// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-JOURNEY-1024 section 7 (owner: q1026-browser-offer; the stored grant and its route = server/browser-grant.ts, index.ts bot PATCH):
// under Settings > Computer & browser, each bot gets ONE switch "Can use your browser" (= `chrome` on/off; unset shows Off). On names the
// screen beside it (section 0C), so the server stores the screen half with it. On the phone the server refuses On and its words show here.
import { useState } from "react";
import { api, useStore } from "@/state/store";
import { Switch } from "./SettingsPrimitives";

export const SCREEN_HELPER = "Includes your screen as a last resort.";

type GrantBot = { id: string; name: string; hidden?: boolean; chrome?: "on" | "off" };

export function BrowserGrantSwitch({ bot }: { bot: GrantBot }) {
  const [error, setError] = useState<string | null>(null);
  const on = bot.chrome === "on";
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
        <div className="text-[13px] text-ink">{bot.name}: Can use your browser</div>
        <div className="mt-0.5 text-[11.5px] text-ink-secondary">
          {bot.chrome === undefined ? `${bot.name} asks the first time a site needs it. ` : ""}{SCREEN_HELPER}
        </div>
        {error && <div role="alert" className="mt-0.5 text-[11.5px] text-ink-secondary">{error}</div>}
      </div>
      <Switch checked={on} aria-label={`${bot.name}: Can use your browser`} onClick={() => void flip()} />
    </div>
  );
}

export function BrowserGrantSwitches() {
  const { state } = useStore();
  const bots = (state.bots as ReadonlyArray<GrantBot>).filter((bot) => !bot.hidden);
  if (!bots.length) return null;
  return <div className="mt-3 flex flex-col">{bots.map((bot) => <BrowserGrantSwitch key={bot.id} bot={bot} />)}</div>;
}
