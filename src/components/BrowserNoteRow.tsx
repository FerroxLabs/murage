// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from "@/lib/i18n";
import { browserNoteLine, type BrowserNote } from "../../shared/browser-note";

/** One quiet line from Murage about a browser step (DESIGN browser-1028 1.5), visible with Tool calls off. */
export function BrowserNoteRow({ note, botName }: { note: BrowserNote; botName?: string }) {
  const line = browserNoteLine(note, botName || t("browserUnavailable.thisBot"));
  return line ? <div className="flex justify-start"><div role="status" data-browser-note={note.kind} className="min-w-0 max-w-full rounded-2xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] leading-5 text-ink-secondary [overflow-wrap:anywhere]">{t(line.key, line.vars)}</div></div> : null;
}
