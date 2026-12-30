// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The messages that wait behind an earlier run, and the one card under them (SPEC projects-cards-1, section 3). It keeps its size in every
// state; nothing in it is orange, because orange stays for Send. The words and the check: lib/earlier-run.ts.
import { Check, Clock, Loader2, TriangleAlert } from "lucide-react";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { useEarlierRunLine, type EarlierRunView, type WaitingMessage } from "@/lib/earlier-run";
import { t } from "@/lib/i18n";
import { AttachedFileChips, AttachedImageGallery } from "./AttachmentPreview";
import { Button } from "./ui/Button";
import "./earlier-run.css";

const failed = (view: EarlierRunView) => view === "failed" || view === "changed";
const going = (view: EarlierRunView) => view === "still" || view === "stopping";

export function EarlierRunCard({ view, name, messages, locked, onCheck, onStop, onCancel }: {
  view: EarlierRunView;
  name: string;
  messages: readonly WaitingMessage[];
  /** A send is on its way out of the message box: the words of a cancelled message could not go there now. */
  locked?: boolean;
  onCheck: () => void;
  onStop: () => void;
  onCancel: () => void;
}) {
  const many = messages.length > 1;
  // Only the answer to a card waits: it stands on that card, so there is no message to show or to cancel here.
  const answer = messages.length === 0;
  const text = view === "changed" ? "composer.earlier.changedText" : failed(view) ? (answer ? "composer.earlier.failedTextAnswer" : many ? "composer.earlier.failedTextMany" : "composer.earlier.failedText")
    : going(view) ? (answer ? "composer.earlier.stillTextAnswer" : many ? "composer.earlier.stillTextMany" : "composer.earlier.stillText")
    : answer ? "composer.earlier.waitingTextAnswer" : many ? "composer.earlier.waitingTextMany" : "composer.earlier.waitingText";
  const still = going(view);
  const working = view === "checking" ? t("composer.earlier.checking") : view === "stopping" ? t("composer.earlier.stopping") : null;
  const Icon = failed(view) ? TriangleAlert : still ? Loader2 : Clock;
  return (
    <div className="er-stack" data-earlier-run={view}>
      <div className="er-held">
        {messages.map((message) => {
          const { display, images, files } = splitTranscriptAttachments(message.text, { hidePasteWrappers: true });
          return (
            <div key={message.queueId} className="er-bubble" data-earlier-run-message>
              {images.length > 0 && <AttachedImageGallery paths={images} />}
              {files.length > 0 && <AttachedFileChips files={files} className={display ? undefined : "mb-0"} />}
              {display && <div dir="auto">{display}</div>}
            </div>
          );
        })}
      </div>
      <div className="er-card">
        <div role="status">
          <p className="er-title">
            <Icon aria-hidden="true" className="lk-ico" />
            <span>{view === "changed" ? t("composer.earlier.changed") : failed(view) ? t("composer.earlier.failed") : still ? t("composer.earlier.still") : answer ? t("composer.earlier.waitingAnswer") : many ? t("composer.earlier.waitingMany", { n: messages.length }) : t("composer.earlier.waiting")}</span>
          </p>
          <p className="er-text">{t(text, { name })}</p>
          {working && <span className="sr-only">{working}</span>}
        </div>
        <div className="er-acts">
          {working
            ? <span className="er-working" aria-hidden="true"><Loader2 className="lk-ico animate-spin" />{working}</span>
            : <Button onClick={still ? onStop : onCheck}>{still ? t("composer.earlier.stop") : failed(view) ? t("gatewayBusy.tryAgain") : t("composer.earlier.check")}</Button>}
          {!answer && <Button kind="quiet" disabled={locked} onClick={onCancel}>{t(many ? "composer.earlier.cancelMany" : "composer.earlier.cancel")}</Button>}
        </div>
      </div>
    </div>
  );
}

/** Under a message that waited, once it was sent. */
export function EarlierRunLine({ sendId }: { sendId?: string }) {
  const line = useEarlierRunLine(sendId);
  if (!line) return null;
  return <p role="status" className="er-line" data-earlier-run-line><Check aria-hidden="true" className="lk-ico" /><span>{line}</span></p>;
}
