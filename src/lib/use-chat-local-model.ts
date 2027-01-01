// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useMemo, useState } from "react";
import { api, useStore, type Bot, type Message } from "@/state/store";
import { LOCAL_MODELS_ROUTES, localPickerModel, USER_LOCAL_SERVER_ID, type LocalServerStatus } from "../../shared/local-models";
import { t } from "./i18n";
import { unavailableSelectionLabel } from "./provider-model-picker";

/** Recheck the selected server before the composer opens, unless the catalog already says the model runs in the cloud. The catalog owns
 *  the model's destination. */
export function useChatLocalModel(bot: Bot, messages: Message[], desktop: boolean | undefined) {
  const { state, refreshInstances } = useStore();
  const { instanceId, model, connectionId } = bot.modelSelection;
  const local = !connectionId ? localPickerModel(model) : null;
  const option = local && state.instances.find(row => row.instanceId === instanceId)?.models.options.find(row => row.id === model);
  const added = Boolean(local && USER_LOCAL_SERVER_ID.test(local.host));
  const host = local && (!option || (added && option.localPlace !== "elsewhere")) ? local.host : undefined;
  const accountReady = state.config !== null && !state.signedOut;
  const { localModelsRevision, localModelsSnapshotRevision } = state;
  const read = useMemo(() => desktop && accountReady && host ? { host, added } : null,
    [desktop, accountReady, host, added, bot.threadId, instanceId, model, state.config?.profile?.subject, state.config?.profile?.email,
      state.connected, localModelsRevision, localModelsSnapshotRevision]);
  const [checked, setChecked] = useState<{ read: typeof read; startedAt: number; status?: LocalServerStatus | "removed"; label?: string }>();
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    void (async () => {
      const answer: { status?: LocalServerStatus | "removed"; label?: string } =
        await api(LOCAL_MODELS_ROUTES.server(read.host), { signal: controller.signal });
      if (!answer.status || controller.signal.aborted) return;
      if (read.added && answer.status === "running") await refreshInstances("due");
      if (!controller.signal.aborted) setChecked({ read, startedAt, status: answer.status, label: answer.label });
    })().catch(() => {
      // No answer: the message box opens as it did before the check, without saying where the model runs.
      if (!controller.signal.aborted) setChecked({ read, startedAt });
    });
    return () => controller.abort();
  }, [read, refreshInstances]);
  const current = checked?.read === read ? checked : undefined;
  const checking = Boolean(desktop && added && host && !current);
  if (!local) return { checking };
  if (checking) return { checking, hidePayer: true, label: `${local.model} · ${t("common.checking")}` };
  const unavailable = current?.status === "removed" || (current?.status === "not-answering" && !messages.some(message =>
    message.at >= current.startedAt && message.role === "bot" && message.kind === "text" && message.turnTerminal && !message.murage &&
    message.engine?.instanceId === instanceId && !message.engine.connectionId && message.engine.model === model));
  if (unavailable) return { checking, hidePayer: true, label: unavailableSelectionLabel(model) };
  if (option) return { checking, hidePayer: Boolean(current && !current.status) };
  const label = current?.label ? `${local.model} · ${current.label}` : local.model;
  return { checking, label };
}
