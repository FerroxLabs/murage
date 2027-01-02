// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings > Skills (1.0.19 page 4 of 14): teach a skill, the library and import, and the scan rules. The scan rules are
// their own card now (they used to ride the page's Advanced slot).
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { sw } from "@/lib/settings-words";
import { cloudCardHidden } from "@/lib/cloud-settings";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { ClaudeCodeImportCard } from "../../ClaudeCodeImportCard";
import { SkillScanRules } from "../../skills/SkillsSettings";
import { SkillsLibraryV10 } from "../../skills/SkillsLibraryV10";
import { WorkspaceFeatureRow } from "../../SettingsModal";
import { PageCards } from "../PageCards";
import { SetRow } from "../SettingRows";
import { Button } from "../../ui/Button";
import { Anchor } from "../../SettingsAnchor";
import { deviceGate, stub } from "./page-kit";

function ScanRules({ anchor }: { anchor?: string | null }) {
  const targeted = anchor === "skill-scan-rules-heading";
  const [open, setOpen] = useState(targeted);
  const region = useId();
  useLayoutEffect(() => { if (targeted) setOpen(true); }, [targeted]);
  return <SetRow title={sw("settings.lookc.skills.scan")} text={sw("settings.lookc.skills.scanNote")} actions={
    <Button aria-expanded={open} aria-controls={region} onClick={() => setOpen(!open)}>
      {open ? sw("settings.view.fewer") : sw("settings.lookc.skills.rules")}
    </Button>
  }><div id={region} hidden={!open}><SkillScanRules /></div></SetRow>;
}

export function skillsCards({ desktop, cloud, mode, anchor }: Pick<SettingsPageProps, "desktop" | "cloud"> & Partial<Pick<SettingsPageProps, "mode" | "anchor">>): SettingsPageCard[] {
  const card = (name: string, anchor: string, render: () => ReactNode): SettingsPageCard => ({
    id: `skills.${name}`, anchor, simple: isSimpleCard(`skills.${name}`), render: () => deviceGate(desktop, anchor, render),
  });
  return [
    card("library", "skills-settings-title", () => <SkillsLibraryV10 advanced={mode === "advanced"} desktop={desktop} cloud={cloud} />),
    card("recorder", "skill-recorder-heading", () => (cloudCardHidden("skill-recorder-heading", cloud) ? stub("skill-recorder-heading") : <WorkspaceFeatureRow feature="skillRecorder" />)),
    card("scan-rules", "skill-scan-rules-heading", () => <ScanRules anchor={anchor} />),
    { id: "connections.claude-code", anchor: "claude-code-import-heading", simple: isSimpleCard("connections.claude-code"),
      render: () => desktop !== true || cloudCardHidden("claude-code-import-heading", cloud) ? stub("claude-code-import-heading") : <ClaudeCodeImportCard /> },
  ];
}

export default function SkillsPage({ mode, desktop, cloud, anchor }: SettingsPageProps) {
  const cards = skillsCards({ desktop, cloud, mode, anchor });
  const render = (card: SettingsPageCard) => <Anchor key={card.id} id={card.anchor}>{card.render()}</Anchor>;
  return <>
    {desktop === true && <>
      {cards.slice(0, 1).map(render)}
      <div className="lk-card divide-y divide-hairline/40 [&_#skill-recorder-heading_.bg-card]:bg-transparent">
        {cards.slice(1, 3).map(render)}
      </div>
    </>}
    <PageCards cards={desktop === true ? cards.slice(3) : cards} mode={mode} />
  </>;
}
