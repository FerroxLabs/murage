// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings > Search, images and dictation (1.0.19 page 7 of 14, page id `webSearch`; PAGES-A-astra.md): Web search, Images,
// Dictation, in that order. Each card keeps its registry id and anchor. The voice card names no vendor and asks for no key
// (Sean 11-06); the last card is a key saved by an older version, Advanced, and renders nothing unless that key is in use
// with no engine that transcribes (standing 11-19). A Cloud window reaches this page only for
// Images (this computer's search and voice keys stay on this computer), so the others are the computer-only stub there.
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { SearchSettings } from "../../SearchSettings";
import { Card, PartSlot, PartsHost } from "../../SettingsPrimitives";
import { ImagesSettings } from "../../ToolsSettings";
import { OwnTranscriptionKeyCard, TranscriptionSettings, useOwnTranscriptionKeyAvailable } from "../../TranscriptionSettings";
import { PageCards } from "../PageCards";
import { SetGroup, SetRow } from "../SettingRows";
import { Button } from "../../ui/Button";
import { Anchor } from "../../SettingsAnchor";
import { SpeakingSpeedRow } from "../../SpeakingSpeedRow";
import { cloudCardHidden } from "@/lib/cloud-settings";
import { deviceGate, stub } from "./page-kit";

export function webSearchCards({ desktop, cloud }: Pick<SettingsPageProps, "desktop" | "cloud">): SettingsPageCard[] {
  const card = (name: string, anchor: string, render: () => ReactNode, thisComputer = false): SettingsPageCard => ({
    id: `webSearch.${name}`, anchor, simple: isSimpleCard(`webSearch.${name}`),
    render: () => deviceGate(desktop, anchor, () => ((thisComputer && cloud) || cloudCardHidden(anchor, cloud) ? stub(anchor) : render())),
  });
  return [
    card("search", "search-settings-heading", () => <SearchSettings />, true),
    card("provider-keys", "search-keys-heading", () => <PartSlot id="webSearch.provider-keys" />),
    card("images", "image-settings-heading", () => <ImagesSettings />),
    card("daily-check", "image-daily-check-heading", () => <PartSlot id="webSearch.daily-check" />),
    card("voice", "voice-settings-heading", () => (
      <Card title={t("settings.voice.title")} subtitle={t("settings.voice.note")}><TranscriptionSettings /><SpeakingSpeedRow /></Card>
    ), true),
    // Never the computer-only stub: in a Cloud window this card is simply not there.
    card("voice-key", "voice-key-heading", () => (cloud ? null : <OwnTranscriptionKeyCard />)),
  ];
}

export default function SearchImagesDictationPage({ mode, desktop, cloud, anchor, children }: SettingsPageProps & { children?: ReactNode }) {
  const ownKey = useOwnTranscriptionKeyAvailable(desktop === true && !cloud);
  const cards = webSearchCards({ desktop, cloud }).filter(card => card.id !== "webSearch.voice-key" || ownKey);
  const [search, keys, images, daily, ...voice] = cards;
  const [showKeys, setShowKeys] = useState(mode === "advanced" || anchor === "search-keys-heading");
  const [showVoice, setShowVoice] = useState(mode === "advanced" || anchor === "voice-settings-heading" || anchor === "voice-key-heading");
  const keysId = useId(), voiceId = useId();
  useLayoutEffect(() => { if (mode === "advanced" || anchor === "search-keys-heading") setShowKeys(true); }, [mode, anchor]);
  useLayoutEffect(() => { if (mode === "advanced" || anchor === "voice-settings-heading" || anchor === "voice-key-heading") setShowVoice(true); }, [mode, anchor]);
  const render = (card: SettingsPageCard) => <Anchor id={card.anchor}>{card.render()}</Anchor>;
  return <PartsHost>
    <SetGroup title={t("searchSettings.title")}>
      {render(search!)}
      <SetRow title={t("settings.l4.searchKeys.title")} actions={
        <Button aria-expanded={showKeys} aria-controls={keysId} onClick={() => setShowKeys(!showKeys)}>{sw(showKeys ? "settings.view.fewer" : "memorySettings.show")}</Button>
      }><div id={keysId} hidden={!showKeys}>{render(keys!)}</div></SetRow>
    </SetGroup>
    <SetGroup title={t("settings.section.images")}>
      {render(images!)}
      <PageCards cards={[daily!]} mode={mode} />
    </SetGroup>
    {children}
    <div className="lk-card">
      <SetRow title={t("settings.voice.title")} actions={
        <Button aria-expanded={showVoice} aria-controls={voiceId} onClick={() => setShowVoice(!showVoice)}>{sw(showVoice ? "settings.view.fewer" : "memorySettings.show")}</Button>
      }><div id={voiceId} hidden={!showVoice}><PageCards cards={voice} mode={mode} /></div></SetRow>
    </div>
  </PartsHost>;
}
