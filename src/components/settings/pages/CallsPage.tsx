// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings > Calls (1.0.19 page 2 of 14): calls to you (off for today, history) first, then the calls your bots place for
// you (the voice account, numbers, your words), which moved here from Connected apps with its id kept
// (connections.phone-calls, anchor phone-calls-heading, so every old link still lands).
import { isSimpleCard } from "@/lib/settings-simple-cards";
import { Suspense } from "react";
import { Phone, Volume2, AudioLines, KeyRound } from "lucide-react";
import type { SettingsPageCard, SettingsPageProps } from "@/lib/settings-page-contract";
import { sw } from "@/lib/settings-words";
import { useStore } from "@/state/store";
import { CallsSettings } from "../../CallsSettings";
import { LazyBoundary, retryableLazy } from "../../LazyBoundary";
import { VoiceNotesStatus, useOwnTranscriptionKeyAvailable } from "../../TranscriptionSettings";
import { SpeakingSpeedRow } from "../../SpeakingSpeedRow";
import { Notice } from "../../ui/Notice";
import { PageCards } from "../PageCards";
import { SetGroup, SetRow } from "../SettingRows";
import { deviceGate } from "./page-kit";

// Its screen and its 8-language words load the first time the page shows (BOT-CALLS-1020).
const PhoneCallsSection = retryableLazy(() => import("../../PhoneCallsSettings"));

export function callsCards({ desktop }: Pick<SettingsPageProps, "desktop">): SettingsPageCard[] {
  return [
    // Off for today and the history work from a paired phone as well (server/route-policy.ts admits both to a companion).
    { id: "calls.calls", anchor: "calls-settings-title", simple: isSimpleCard("calls.calls"), render: () => (desktop === undefined ? deviceGate(desktop, "calls-settings-title", () => null) : <CallsSettings />) },
    {
      id: "connections.phone-calls", anchor: "phone-calls-heading", simple: isSimpleCard("connections.phone-calls"),
      render: () => deviceGate(desktop, "phone-calls-heading", () => (
        <LazyBoundary inline onRetry={PhoneCallsSection.retry}><Suspense fallback={null}><PhoneCallsSection.Component /></Suspense></LazyBoundary>
      )),
    },
  ];
}

export default function CallsPage({ mode, desktop, cloud }: SettingsPageProps) {
  const { state, dispatch } = useStore();
  const ownKey = useOwnTranscriptionKeyAvailable(desktop === true && !cloud);
  const voice = state.config?.tts;
  const configured = voice?.ready === true && Boolean(voice.routes?.transcribe);
  return <>
    {desktop === true && <>
      <Notice icon={Phone} tone={configured ? "ok" : undefined}
        title={sw(configured ? "settings.calls.statusReady" : "settings.calls.statusPartial")} />
      <SetGroup title={sw("settings.calls.dictation")}>
        <VoiceNotesStatus route={voice?.routes?.transcribe} row />
        {ownKey && <SetRow icon={KeyRound} title={sw("settings.calls.transcriptionKey")}
          onOpen={() => dispatch({ type: "toggleAppSettings", open: true, section: "webSearch", anchor: "voice-key-heading" })} />}
      </SetGroup>
      <SetGroup title={sw("settings.calls.readAloud")}>
        <SetRow icon={Volume2} title={sw("settings.calls.speed")} actions={<SpeakingSpeedRow select />} />
        <SetRow icon={AudioLines} title={sw("settings.calls.botVoice")} text={sw("settings.calls.botVoiceBody")} />
      </SetGroup>
    </>}
    <PageCards cards={callsCards({ desktop })} mode={mode} />
  </>;
}
