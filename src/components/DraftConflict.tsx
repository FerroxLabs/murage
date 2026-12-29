// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { t } from "@/lib/memory-words-pack";

export type DraftCopies = { texts: string[]; keep(text: string): void; discard(text: string): void };
const button = "min-h-10 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";

function DraftBox({ text, discard, reload, label }: { label?: string; text: string; discard(): void; reload?: () => void }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); }
    catch { setCopied(false); }
  };
  return <div className="min-w-0 basis-full space-y-2 text-[13px] text-ink">
    <label className="block space-y-1">{t("memoryPanel.draft.hint")}
      <textarea aria-label={label} readOnly dir="auto" rows={3} value={text} className="w-full min-w-0 select-text rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" />
    </label>
    <div className="flex flex-wrap gap-2">
      {reload && <button type="button" className={button} onClick={reload}>{t("memoryPanel.reload")}</button>}
      <button type="button" className={button} onClick={copy}>{t("memoryPanel.draft.copy")}</button>
      <button type="button" className={button} onClick={discard}>{t("memoryPanel.draft.discard")}</button>
    </div>
    {copied === true && <p role="status">{t("common.copied")}</p>}
    {copied === false && <p role="alert">{t("memoryPanel.copyFailed")}</p>}
  </div>;
}

export function DraftConflict({ copies, text, current, onReload, label, alert }: { alert?: string; label?: string; copies: DraftCopies; text?: string; current?: string; onReload?: () => void }) {
  return <>
    {onReload && text !== undefined && <div className="min-w-0 basis-full space-y-2 text-[13px] text-ink">
      <p role={alert ? "alert" : "status"}>{alert ?? t("memoryReview.error.conflict")}</p>
      {current !== undefined && <p dir="auto" className="whitespace-pre-wrap break-words">{current}</p>}
      <DraftBox label={label} text={text} reload={() => { copies.keep(text); onReload(); }} discard={onReload} />
    </div>}
    {copies.texts.map(words => <DraftBox key={words} text={words} discard={() => copies.discard(words)} />)}
  </>;
}
