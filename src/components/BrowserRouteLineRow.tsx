// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-JOURNEY-1024 sections 0C + 5 (owner: q1026-browser-offer; the line itself is written by the server, browser-ladder.ts): the one
// line about the browser route of a request, under the chat, with at most one button. [Let Dax use my browser] always carries the screen
// helper in the same row (W13c) and is the one-click OK (the bot PATCH, chrome=on via offer: never lifts an Off). Not on the computer running Murage, the same button
// reads "Allow on your computer" and stores nothing (S-F). [Undo] puts the grant back to not decided.
import { useState } from "react";
import { api } from "@/state/store";
import { knownComputer } from "@/lib/surface";

export const SCREEN_HELPER = "Includes your screen as a last resort.";

export type RouteLineView = { state: string; rung: number; text: string; button?: string; helper?: string };

export function BrowserRouteLineRow({ line, botId, botName, computer = knownComputer() !== false }: { line: RouteLineView; botId: string; botName: string; computer?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const write = async (chrome: "on" | null) => {
    setError(null);
    try { await api(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify(chrome === "on" ? { chrome, via: "offer" } : { chrome }) }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const offer = line.button === "let-use-browser";
  return (
    <div className="flex justify-start">
      <div role="status" data-testid="browser-route-line" className="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-2xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
        <span>{line.text}</span>
        {offer && (computer
          ? <button type="button" data-testid="browser-route-line-offer" onClick={() => void write("on")} className="shrink-0 rounded-full border border-hairline/50 px-3 py-1 text-[12px] text-ink hover:bg-control">Let {botName} use my browser</button>
          : <span data-testid="browser-route-line-offer" className="shrink-0 text-[12px] text-ink">Allow on your computer</span>)}
        {offer && <span className="text-[11.5px]">{line.helper ?? SCREEN_HELPER}</span>}
        {line.button === "undo" && <button type="button" data-testid="browser-route-line-undo" onClick={() => void write(null)} className="shrink-0 rounded-full border border-hairline/50 px-3 py-1 text-[12px] text-ink hover:bg-control">Undo</button>}
        {error && <span role="alert" className="text-[11.5px]">{error}</span>}
      </div>
    </div>
  );
}
