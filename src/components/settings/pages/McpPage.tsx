// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { cloudCardHidden } from "@/lib/cloud-settings";
import { isSimpleCard } from "@/lib/settings-simple-cards";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { McpServersPanel } from "../../McpServersPanel";
import { ChevronDown } from "lucide-react";
import { PageCards } from "../PageCards";
import { stub } from "./page-kit";

function Servers() {
  const { dispatch } = useStore();
  return <>
    <McpServersPanel embedded />
    <p className="mt-4 text-[13px] text-ink-secondary">
      {sw("settings.mcp.appsNote")}{" "}
      <button type="button" className="rounded px-1 text-accent-text underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
        onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "connections" })}>{sw("settings.page.connections")}</button>
    </p>
  </>;
}

export default function McpPage({ mode, desktop, cloud }: SettingsPageProps) {
  const cards: SettingsPageCard[] = [
    { id: "connections.mcp", anchor: "mcp-servers-heading", simple: true,
      render: () => desktop !== true || cloudCardHidden("mcp-servers-heading", cloud) ? stub("mcp-servers-heading") : <Servers /> },
    { id: "mcp.manual", anchor: "mcp-manual-heading", simple: isSimpleCard("mcp.manual"),
      render: () => desktop !== true || cloudCardHidden("mcp-manual-heading", cloud) ? stub("mcp-manual-heading") : (
        <details className="group rounded-xl bg-card px-4">
          <summary data-setting-control="mcp-manual-heading" className="flex min-h-11 cursor-pointer items-center gap-2 rounded text-[13px] font-medium text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
            <ChevronDown size={16} aria-hidden="true" className="-rotate-90 group-open:rotate-0" />
            {sw("settings.l1.mcp.title")}
          </summary>
          <p className="pb-4 text-[13px] text-ink-secondary">{sw("settings.mcp.manualNote")}</p>
        </details>
      ) },
  ];
  return <PageCards cards={cards} mode={mode} />;
}
