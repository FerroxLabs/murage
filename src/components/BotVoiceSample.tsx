// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { Loader2, Play, Square } from "lucide-react";
import { Button } from "./ui/Button";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { api, useStore, type Bot } from "@/state/store";
import { speaker } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import { botSettingsWord as word } from "./settings/bot-settings-words";
import { previewButton, previewMessageId, rowPreview, voiceAccount, voiceSelection, voicesUrl, type PickerVoice, type RowPreviewState } from "./voice-picker-model";

const wave = [4, 9, 14, 7, 17, 11, 6, 13, 19, 8, 12, 4, 13, 17, 7, 14, 10, 5, 12, 8, 5, 10, 6, 3];

export function BotVoiceSample({ name, state, onPlay }: { name: string; state: RowPreviewState; onPlay: () => void }) {
  const button = previewButton(state, name);
  return (
    <div className="bot-voice-sample">
      <button type="button" className="bot-voice-sample-play" aria-label={button.label} aria-busy={state === "loading" || undefined} onClick={onPlay}>
        {state === "loading" ? <Loader2 size={16} aria-hidden className="animate-spin motion-reduce:animate-none" /> :
          state === "playing" ? <Square size={13} fill="currentColor" aria-hidden /> : <Play size={15} fill="currentColor" aria-hidden />}
      </button>
      <b className="min-w-0 wrap-anywhere">{name}</b>
      <span className="bot-voice-wave" data-playing={state === "playing"} aria-hidden="true">
        {wave.map((height, index) => <i key={index} style={{ height }} />)}
      </span>
    </div>
  );
}

export function StudioVoiceSample({ bot, active, onChange }: { bot: Bot; active: boolean; onChange: () => void }) {
  const tts = useStore().state.config?.tts;
  const { capabilities } = useDesktopCapabilities();
  const { provider, configured, hostedVia } = voiceAccount(bot, tts, capabilities.host.platform);
  const speech = useSpeech();
  const url = active && provider && configured ? voicesUrl(provider, { botId: bot.id }) : null;
  const route = provider === "flux" ? hostedVia : null;
  const [list, setList] = useState<{ url: string; route: typeof route; voices: PickerVoice[] }>();
  useEffect(() => {
    if (!url) return;
    let live = true;
    void (api(url) as Promise<{ voices?: PickerVoice[] }>).then(answer => {
      if (live) setList({ url, route, voices: answer.voices ?? [] });
    }, () => { if (live) setList(undefined); });
    return () => { live = false; };
  }, [url, route]);
  const voices = list && list.url === url && list.route === route ? list.voices : [];
  const { currentVoice, selectedVoice } = voiceSelection(bot, provider, tts, voices);
  const messageId = previewMessageId(bot.id, selectedVoice) + ":studio";
  useEffect(() => () => {
    if (speaker.state.messageId === messageId) speaker.stop();
  }, [active, messageId, route]);
  const { state, error } = rowPreview(speech, messageId);
  const play = () => {
    if (state === "loading" || state === "playing") speaker.stop();
    else void speaker.speak(word("voiceSample"), { voiceId: selectedVoice || undefined, botId: bot.id, messageId });
  };
  return <div>
    <div className="mb-1 text-[12px]">{word("studioVoice")}</div>
    <div className="bot-studio-voice min-w-0">
      {currentVoice && <BotVoiceSample name={currentVoice.label} state={state} onPlay={play} />}
      <Button onClick={onChange} className="bot-look-action ms-auto">{word("studioVoiceChange")}</Button>
    </div>
    {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
  </div>;
}
