// Typed confirmation for the two actions that destroy work irreversibly.
//
// Deleting a bot removes its whole transcript, and deleting a room removes the
// conversation the team had in it. Both were a single click with no undo, while
// far smaller actions in this app already ask (ComputerPanel.tsx:748,
// LocalComputerSection.tsx:161). This closes that gap.
//
// The user types the NAME rather than the word "delete" on purpose: it confirms
// WHICH thing is going, not merely that they meant to click. Muscle memory can
// type "delete" on the wrong row; it cannot type the wrong name by accident.
import { useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { useEffect, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";

import { t } from "@/lib/i18n";
import { Button, IconButton } from "./ui/Button";
import { Field } from "./ui/Field";
import { FormRow } from "./ui/FormRow";
import { botSettingsWord } from "./settings/bot-settings-words";
import { useDeletionPreview } from "@/lib/use-deletion-preview";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import { enterSaves } from "@/lib/composer-enter";

type DeleteProps = {
  lead?: string;
  facts?: { label: string; value: string }[];
  canArchive?: boolean;

  name: string;
  kind: string;
  detail?: string;
  /** Heading override for a delete that is not one named thing (a bulk
   * delete names its count instead). Default: Delete {kind} "{name}"? */
  title?: string;
  /** Exactly what is going, one line each, when `name` alone cannot say it
   * (bulk delete). Shown in full, scrolling if long: the person must be able
   * to read every name before typing the confirmation. */
  items?: string[];
  /** What is being deleted, for the saved-files count and the backups line
   * (GET /api/deletion-preview). */
  preview?: { botId?: string; groupId?: string; threadId?: string };
  /** One more plain line under the detail (bulk archived delete: the addresses stay). */
  extraLine?: string;
  onCancel: () => void;
  /** A parked inbox's confirm token rides along only when the preview offered one. */
  onConfirm: (options?: { emailConfirm: string }) => void;
};

export function ConfirmDelete(props: DeleteProps) {
  const [attempt, retry] = useState(0);
  const target = JSON.stringify([props.preview, props.name, props.items, attempt]);
  return <DeleteDialog key={target} {...props} onRetry={() => retry(attempt + 1)} />;
}

function DeleteDialog({
  lead, facts, canArchive, onRetry,
  name,
  kind,
  detail,
  title,
  items,
  preview,
  extraLine,
  onCancel,
  onConfirm,
}: DeleteProps & { onRetry: () => void }) {
  // Remount for each target or retry so late answers and old typed words cannot authorise another delete.
  const [typed, setTyped] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const matches = typed.trim().toLowerCase() === name.trim().toLowerCase();
  const gated = Boolean(preview?.botId) && !preview?.threadId;
  const { counts, email, ready } = useDeletionPreview(preview);
  const waiting = !!facts && gated && !counts;
  useEffect(() => {
    if (!waiting) return;
    const timeout = setTimeout(() => setFailed(true), 10000);
    return () => clearTimeout(timeout);
  }, [waiting]);
  const canConfirm = matches && (!gated || ready) && !waiting;
  const sentFor = useRef(false);
  const confirm = () => {
    if (!canConfirm || sentFor.current) return; // a double click or Enter plus a click sends one Delete per activation
    sentFor.current = true;
    // Presence matters: forward any string token offered by the preview.
    if (gated && email && typeof email.confirm === "string") onConfirm({ emailConfirm: email.confirm });
    else onConfirm();
  };

  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "confirm-delete", kind: "dialog", initialFocus: "input", onEscape: onCancel });

  const messages = counts?.messages == null ? "" : t(counts.messages === 1 ? "ux.face-g2.delete.msg" : "ux.face-g2.delete.msgs", { n: counts.messages });
  const files = counts?.savedFiles ? t(counts.savedFiles === 1 ? "ux.face-g2.delete.file" : "ux.face-g2.delete.files", { n: counts.savedFiles }) : "";
  const typeLabel = t("ux.face-g2.delete.type", { name });
  const [before, after] = t("ux.face-g2.delete.type").split("{name}");
  return <LayerSurface handle={layer}>
    <div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/50 p-2 max-[519px]:items-end"
      onClick={onCancel} role="presentation">
      <div className={`${BOX_FRAME} lk-dialog w-full max-w-[440px] max-h-[calc(var(--vvh,100dvh)-16px)]`} data-size="440"
        onClick={event => event.stopPropagation()} ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="confirm-delete-title">
        <BoxHead className="lk-dialog-head">
          <h2 id="confirm-delete-title" className="lk-dialog-title min-w-0 break-words">{title ?? t("ux.face-g2.delete.title", { name })}</h2>
          <IconButton icon={X} name={t("projects.dialog.close")} onClick={onCancel} />
        </BoxHead>
        <BoxBody className="lk-dialog-body break-words text-[13.5px] leading-5">
          <p>{lead ? <><strong>{lead}</strong> <span className="text-ink-secondary">{botSettingsWord("deleteNoUndo")}</span></> : detail}</p>
          {waiting ? failed
            ? <div role="alert">{t("ux.face-g2.delete.countFailed")} <Button onClick={onRetry}>{t("ux.face-g2.delete.retry")}</Button></div>
            : <div role="status" className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />{t("ux.face-g2.delete.counting")}</div>
            : <dl>
              {facts?.map(({ label, value }) => <FormRow key={label} label={label} readOnly>
                {[value, label === t("ux.face-g2.delete.chats") && messages, label === t("ux.face-g2.delete.also") && files].filter(Boolean).join(", ")}
              </FormRow>)}
              {!facts && (messages || files) && <FormRow label={t("ux.face-g2.delete.also")} readOnly>{[messages, files].filter(Boolean).join(", ")}</FormRow>}
              {gated && email && <FormRow label={t("ux.face-g2.delete.email")} readOnly>
                <p data-testid="confirm-delete-email">{t("ux.face-g2.delete.address", { address: email.address })}</p>
              </FormRow>}
            </dl>}
          {items && <ul aria-label={t("ux.face-g2.delete.list")} className="max-h-[148px] overflow-auto rounded-lg bg-inset px-3 py-2 text-[13px] leading-[22px]">
            {items.map((item, index) => <li key={index}>{item}</li>)}
          </ul>}
          {extraLine && <p>{extraLine}</p>}
          {canArchive && <p>{t("ux.face-g2.delete.archiveInstead", { name })}</p>}
          {preview && <div className="text-[12.5px] leading-[18px] text-ink-secondary">
            {t("ux.face-g2.delete.backups")} <button type="button" className="min-h-8 font-medium text-ink underline max-[519px]:min-h-11"
              aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? "ux.face-g2.delete.less" : "ux.face-g2.delete.whatStays")}</button>
            {expanded && <p>{t("ux.face-g2.delete.engines")}</p>}
          </div>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot block! pt-3.5! pb-4!">
          <div className="mb-1.5 break-words text-[12.5px] text-ink-secondary">{before}<strong className="text-ink">{name}</strong>{after}</div>
          <Field label={typeLabel} value={typed} onChange={event => setTyped(event.target.value)} placeholder={name}
            onKeyDown={event => { if (enterSaves(event)) confirm(); }} autoComplete="off" spellCheck={false} />
          <div className="mt-3.5 flex flex-wrap justify-end gap-2">
            <Button kind="quiet" onClick={onCancel}>{t("ux.face-g2.cancel")}</Button>
            <Button kind="danger" onClick={confirm} disabled={!canConfirm}>{t("ux.face-g2.delete.action", { kind })}</Button>
          </div>
        </BoxFoot>
      </div>
    </div>
  </LayerSurface>;
}

export { useDeletionPreview };
