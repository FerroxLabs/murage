import { isFluxCheckReason } from "../../shared/flux-refusal";
import { fluxCheckLine } from "../../shared/flux-refusal-copy";
import { Loader2, Square, Volume2 } from "lucide-react";

import { speaker } from "@/lib/tts";
import { useReadAloudSpeech, useReplySpeech } from "@/lib/tts/reply-speech";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { isReading, toggleReadAloud } from "@/lib/read-aloud";

/** Read one reply aloud. Beside the copy control, and it
 * becomes Stop while this message is the one being read: "read" and "stop"
 * are the same intent twice.
 *
 * Hidden when the workspace has no voice endpoint at all, the same check the
 * call button uses (`tts.configured`): a control that can only fail is noise.
 * With an endpoint but no voice picked for this bot it stays, disabled, saying
 * what it needs. What is read (code left out) and the one-at-a-time rule live
 * in src/lib/read-aloud.ts. */
export function SpeakButton({
  text,
  threadId,
  botId,
  messageId,
  voiceId,
}: {
  text: string;
  threadId: string;
  botId?: string;
  messageId: string;
  voiceId?: string;
}) {
  const { state } = useStore();
  const speech = useReadAloudSpeech();
  const reply = useReplySpeech();
  const tts = state.config?.tts;
  const configured = Boolean(tts?.configured);
  if (!configured) return null;
  const ready = Boolean(voiceId || tts?.voice);
  const mine = isReading(speech, messageId, threadId);
  const preparing = mine && speech.status === "preparing";

  return (
    <>
    <button
      onClick={() => toggleReadAloud(speaker, { text, threadId, botId, messageId, voiceId })}
      disabled={!ready && !mine}
      tabIndex={-1}
      aria-label={mine ? t("chatHeader.stopShort") : t("reply.read")}
      title={!mine && !ready ? t("reply.pickVoice") : undefined}
      aria-description={!mine && !ready ? t("reply.pickVoice") : undefined}
      data-speaking={mine || undefined}
    >
      {preparing ? <Loader2 size={14} className="animate-spin" /> : mine ? <Square size={14} className="fill-current" /> : <Volume2 size={14} />}
    </button>
    {reply.notice && reply.noticeThreadId === threadId && reply.noticeMessageId === messageId && <span role="status" className="text-xs text-ink-secondary">{isFluxCheckReason(reply.notice) ? fluxCheckLine(reply.notice) : t(`ux.d24.${reply.notice}`)}</span>}
    </>
  );
}
