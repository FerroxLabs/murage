// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Hidden bots card on the How every bot behaves page: every bot hidden from the sidebar, with Unhide and Delete (1.0.26 E05). The sidebar's "Show hidden" sits above a
// long list and was out of reach with 40 bots, which left a hidden bot with no place to delete it.
import { useRef, useState } from "react";
import { isHiddenFromSidebar } from "@/lib/settings-simple-cards";
import { api, useStore, type Bot } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { newDeleteAttempt } from "@/state/page-intent";
import { ConfirmDelete } from "./ConfirmDelete";
import { Card } from "./SettingsPrimitives";
import { botDeleteDetail } from "./Sidebar";

export function HiddenBotsSettings() {
  const { state, dispatch } = useStore();
  const hidden = state.bots.filter(isHiddenFromSidebar);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pendingDelete, setPendingDelete] = useState<Bot | null>(null);
  const unhiding = useRef(false);
  if (hidden.length === 0 && !pendingDelete) return null;

  const unhide = async (bot: Bot) => {
    if (unhiding.current) return;
    unhiding.current = true;
    setBusy(bot.id);
    setError("");
    try {
      const response = await api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ sidebarHidden: false }) });
      dispatch({ type: "botPatched", ...fromAnswer(response.bot), bot: response.bot });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { unhiding.current = false; setBusy(null); }
  };

  return (
    <Card title="Hidden bots" subtitle="Bots hidden from the sidebar. Their work continues.">
      <ul className="flex flex-col gap-1" data-hidden-bots>
        {hidden.map((bot, index) => (
          <li key={bot.id} className="flex items-center gap-2 text-[13px]" data-hidden-bot={bot.id}>
            <span className="min-w-0 flex-1 truncate text-ink">{bot.name}</span>
            <button type="button" data-setting-control={index === 0 ? "hidden-bots-heading" : undefined} disabled={busy !== null} onClick={() => void unhide(bot)} aria-label={`Unhide ${bot.name}`}
              className="rounded-md border border-hairline/40 px-2 py-1 text-[12px] hover:bg-control disabled:opacity-50">Unhide</button>
            <button type="button" disabled={busy !== null} onClick={() => setPendingDelete(bot)} aria-label={`Delete ${bot.name}`}
              className="rounded-md border border-hairline/40 px-2 py-1 text-[12px] text-danger hover:bg-control disabled:opacity-50">Delete</button>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      {pendingDelete && (
        <ConfirmDelete
          name={pendingDelete.name}
          kind="bot"
          preview={{ botId: pendingDelete.id }}
          detail={botDeleteDetail(pendingDelete, state.groups)}
          onCancel={() => setPendingDelete(null)}
          onConfirm={(options) => {
            dispatch({ type: "deleteBot", source: "local", botId: pendingDelete.id, attempt: newDeleteAttempt(), ...(options?.emailConfirm !== undefined ? { emailConfirm: options.emailConfirm } : {}) });
            setPendingDelete(null);
          }}
        />
      )}
    </Card>
  );
}
