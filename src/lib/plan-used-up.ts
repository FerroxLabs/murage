// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Used up until Tue 07:02" for the model button (1.0.28): read from what the engines already reported, never asked of an engine.
// Its own lazy module, fetched only for a chat on a subscription, so the first screen does not carry it.
import { api, type InstanceInfo, type ModelSelection } from "@/state/store";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import type { AccountEngine } from "./model-accounts";
import { accountUsage, usedUpText } from "./model-picker-view";
import { payerOf } from "./provider-model-picker";
import "./settings-copy";

export interface PlanUsedUp { text: string; until: number | null }
export async function planUsedUp(bot: { id: string }, selection: ModelSelection, instances: readonly InstanceInfo[], connections: readonly PublicProviderConnection[]): Promise<PlanUsedUp | undefined> {
  const report = await api("/api/plan-usage").catch(() => undefined) as { accounts?: unknown; serverNow?: unknown } | undefined;
  const engine = instances.find((instance) => instance.instanceId === selection.instanceId) as unknown as AccountEngine | undefined;
  const connection = connections.find((row) => row.id === selection.connectionId);
  const { usedUntil } = accountUsage({ id: "", kind: connection ? "connection" : "engine", state: "ready", name: "", payer: payerOf(selection, instances, connections), ...(connection ? { connection } : { engine }) },
    Array.isArray(report?.accounts) ? report.accounts : [], bot, Number(report?.serverNow) || Date.now());
  return usedUntil === undefined ? undefined : { text: usedUpText(usedUntil), until: usedUntil };
}
