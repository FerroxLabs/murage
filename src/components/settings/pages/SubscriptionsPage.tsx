// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { SettingsPageProps } from "@/lib/settings-page-contract";
import { useStore } from "@/state/store";
import { ClaudeAccountsSettings } from "../../ClaudeAccountsSettings";
import { PlanUsageCard } from "../../PlanUsageCard";
import { ModelAccounts } from "../ModelAccounts";
import { PageCards } from "../PageCards";
import { aiCard, modelsLive } from "./ModelsPage";
import { deviceGate } from "./page-kit";

export default function SubscriptionsPage(props: SettingsPageProps) {
  const { mode } = props;
  const { refreshInstances } = useStore();
  return deviceGate(modelsLive(props), "signin-heading", () => (
    <PageCards mode={mode} cards={[
      { id: "subscriptions.signin", anchor: "signin-heading", simple: true, render: () => (
        <div tabIndex={-1} data-setting-control="signin-heading" className="space-y-5">
          <ModelAccounts />
          <PlanUsageCard />
        </div>
      ) },
      aiCard("models.claude-accounts", () => <ClaudeAccountsSettings onChanged={refreshInstances} />),
    ]} />
  ));
}
