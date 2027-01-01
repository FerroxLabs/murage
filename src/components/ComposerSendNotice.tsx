import { X } from "lucide-react";

import { t } from "@/lib/i18n";
import { PASTED_KEY } from "@/lib/first-run-first-words";
import { messageSizeLabels } from "../../shared/message-limits";
import { FUIGO_PENDING_SEND_LINE } from "../../shared/fuigo-pending";

/** Why the composer kept a message instead of sending it, or changed it.
 *
 * `too-large` is the composer's own check, made before anything leaves the
 * renderer. `refused` is the harness answering 413 anyway: a harness with a
 * different bound, or a body the JSON escaping pushed past it.
 *
 * The two `flux-key` cases are not failures at all, which is why the notice
 * below takes a tone. The composer pulled a pasted key out of the message
 * before it could be sent, because a key that reaches send is a key in the
 * transcript, on disk, and in the next prompt a model reads. Saying nothing
 * would be worse than the paste: the person would think their key went
 * somewhere and have no idea where.
 *
 * `upload-pending` is Enter arriving before an attached image has finished
 * uploading. Sending anyway used to hand the image to the NEXT draft, so the
 * send is held and the reason is said out loud; it clears itself the moment
 * the intake lands and the chip appears. */
export type ComposerSendNoticeState =
  | { kind: "too-large"; sizeBytes: number }
  | { kind: "refused"; sizeBytes: number }
  | { kind: "upload-pending" }
  | { kind: "flux-key-saved" }
  | { kind: "flux-key-failed" }
  /** U36: the send's journal could not be written on this device, so it was not sent (the words stay). */
  | { kind: "not-saved" }
  | { kind: "not-sent" }
  /** U36: an earlier send of these words, before they were edited, already reached the bot. */
  | { kind: "earlier-arrived" }
  /** U36: whether an earlier send arrived could not be checked, so this press waits for the next one. */
  | { kind: "check-failed" }
  /** CLOUD-FUIGO-FIRST: the server answered 409 fuigo_pending (Fuigo is still getting ready on this Cloud home); the words stay. */
  | { kind: "fuigo-pending" }
  /** It is not clear which open question the words answer, or theirs has closed: nothing was sent. */
  | { kind: "questionsOpen" }
  | { kind: "answerNotUsed" }
  /** The server's disk is full, so nothing was sent; the words stay. */
  | { kind: "disk-full" };

export function composerSendNoticeText(notice: ComposerSendNoticeState): string {
  if (notice.kind === "flux-key-saved") return PASTED_KEY.saved;
  if (notice.kind === "flux-key-failed") return PASTED_KEY.failed;
  if (notice.kind === "upload-pending") return t("composer.uploadPending");
  if (notice.kind === "not-sent") return t("sendNotice.refused");
  if (notice.kind === "questionsOpen" || notice.kind === "answerNotUsed") return t(`sendNotice.${notice.kind}`);
  if (notice.kind === "not-saved") return t("send.notSaved");
  if (notice.kind === "earlier-arrived") return t("send.earlierArrived");
  if (notice.kind === "check-failed") return t("send.checkFailed");
  if (notice.kind === "fuigo-pending") return FUIGO_PENDING_SEND_LINE;
  if (notice.kind === "disk-full") return t("ux.l2b.disk.refusing");
  const { size, limit } = messageSizeLabels(notice.sizeBytes);
  return notice.kind === "too-large"
    ? t("composer.tooLarge", { size, limit })
    : t("composer.refusedTooLarge", { size });
}

/** A caught key is good news and a refused message is bad news, and they must
 *  not look the same. Waiting on an upload is neither: nothing went wrong and
 *  nothing was lost, so it reads as a status rather than an alarm. */
function noticeIsFailure(notice: ComposerSendNoticeState): boolean {
  return notice.kind !== "flux-key-saved" && notice.kind !== "upload-pending" && notice.kind !== "earlier-arrived" && notice.kind !== "fuigo-pending";
}

/** The inline explanation beside the composer. It is an alert, so a screen
 * reader announces it the moment Enter does nothing else; the textarea
 * points at it through aria-describedby for as long as it stands. */
export function ComposerSendNotice({
  id,
  notice,
  onDismiss,
}: {
  id: string;
  notice: ComposerSendNoticeState | null;
  onDismiss: () => void;
}) {
  if (!notice) return null;
  const dismiss = t("composer.dismissNotice");
  const failure = noticeIsFailure(notice);
  return (
    <div
      id={id}
      role={failure ? "alert" : "status"}
      className={
        "mb-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-[12.5px] "
        + (failure ? "border-danger/30 bg-danger/10 text-danger" : "border-hairline/40 bg-card text-ink-secondary")
      }
    >
      <span className="min-w-0 flex-1">{composerSendNoticeText(notice)}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={dismiss}
        title={dismiss}
        className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-control"
      >
        <X size={13} strokeWidth={2.5} aria-hidden="true" />
      </button>
    </div>
  );
}
