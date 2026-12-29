// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useStoreIfAny } from "@/state/store";
import { useDesktopSurface } from "@/lib/use-surface";
import { t } from "@/lib/memory-words-pack";

export default function InspectLink({ id, version, botId, className }: { id: string; version: number; botId?: string; className: string }) {
  const store = useStoreIfAny();
  const desktop = useDesktopSurface();
  if (!store || !desktop) return null;
  const { state, dispatch } = store;
  const owner = botId ?? state.selectedId;
  if (!state.bots.some(bot => bot.id === owner)) return null;
  return <button type="button" className={className} onClick={() => {
    if (owner !== state.selectedId) dispatch({ type: "select", id: owner });
    dispatch({ type: "workspacePane", action: { type: "show", section: "memory", memoryRequest: { botId: owner, id, version } } });
  }}>{t("memorySettings.inspect")}</button>;
}
