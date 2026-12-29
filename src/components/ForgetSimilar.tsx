// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import "@/lib/face-last3-words";
import { t } from "@/lib/i18n";
import type { AlsoLine } from "@/lib/memory-notes";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Dialog } from "./ui/Dialog";

export function ForgetSimilar({ lines, busy, onKeep, onForget, said }: {
  lines: AlsoLine[]; busy: boolean; onKeep: () => void; onForget: (chosen: AlsoLine[]) => void; said?: string;
}) {
  const [picked, setPicked] = useState<AlsoLine[]>([]);
  // Only consent for the exact lines still on screen counts.
  const chosen = lines.filter(line => picked.includes(line));
  return <Dialog size={560} title={t("ux.face-last3.similar")} text={t("ux.face-last3.choose")} onClose={onKeep}
    actions={<>
      <Button kind="quiet" disabled={busy} onClick={onKeep}>{t("ux.face-last3.keep")}</Button>
      <Button kind="primary" disabled={busy || !chosen.length} onClick={() => onForget(chosen)}>{t("memoryNotes.forgetTheseToo")}</Button>
    </>}>
    {said && <p className="whitespace-pre-wrap break-words text-[13px]">{said}</p>}
    {lines.length > 5 && <div className="flex items-center justify-between text-[13px]">
      <span>{t("ux.face-last3.selected", { selected: chosen.length, total: lines.length })}</span>
      <Button kind="quiet" disabled={busy || !chosen.length} onClick={() => setPicked([])}>{t("ux.face-last3.clear")}</Button>
    </div>}
    <ul className="lk-picks max-h-[42dvh] overflow-y-auto">{lines.map(line =>
      <li key={JSON.stringify([line.threadId, line.id])}><Checkbox label={t("memoryNotes.alsoRemembered", { line: line.text })}
        checked={chosen.includes(line)} disabled={busy} onChange={check => setPicked(check ? [...chosen, line] : chosen.filter(item => item !== line))} /></li>)}</ul>
    <p className="text-[13px] text-ink-secondary">{t("ux.face-last3.caution")}</p>
  </Dialog>;
}
