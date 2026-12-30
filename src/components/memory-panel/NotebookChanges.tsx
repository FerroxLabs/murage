// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A tracked notebook that needs the owner (m-states "A notebook changed"): Review the change, or Stop tracking.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { errorSentence } from "@/lib/memory-review";
import { importSentence } from "@/lib/memory-words";
import { AskCard, AskItem, lineButton, strongButton } from "./parts";

interface Link { id: string; selection: { kind: string; botId?: string; topic?: string; section?: string }; error?: string }
const ask = (action: Record<string, unknown>) => api("/api/memory/action", { method: "POST", body: JSON.stringify(action) });

export function NotebookChanges({ botId, token, canReview, onReview }: { botId?: string; token: number; canReview: boolean; onReview: () => void }) {
  const { state } = useStore();
  const [links, setLinks] = useState<Link[]>([]), [cursor, setCursor] = useState<string>(), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const load = useCallback(async (from?: string) => {
    const mine = ++turn.current;
    if (!from) { setLinks([]); setCursor(undefined); }
    try {
      const answer = await ask({ action: "import-review-list", ...(botId ? { botId } : {}), ...(from ? { cursor: from } : {}) }) as { links?: Link[]; nextCursor?: string } | null;
      if (mine !== turn.current) return;
      setLinks(before => from ? [...before, ...(answer?.links ?? [])] : answer?.links ?? []); setCursor(answer?.nextCursor);
    } catch { /* the list below says when memory cannot be read */ }
  }, [botId]);
  useEffect(() => { void load(); return () => { turn.current++; }; }, [load, token]);
  if (!links.length && !cursor) return null;
  const nameOf = (link: Link) => t(link.error === "MEMORY_IMPORT_REVIEW_CONFLICT" ? "memoryPanel.notebook.changed" : "memoryPanel.notebook.look", {
    name: link.selection.kind === "bot" ? state.bots.find(bot => bot.id === link.selection.botId)?.name ?? t("memorySettings.botGone") : link.selection.section || t("memorySettings.general"),
  });
  const stop = async (link: Link) => {
    setBusy(true); setError(null);
    try { await ask({ action: "import-stop-tracking", id: link.id }); await load(); } catch (cause) { setError(errorSentence(cause)); } finally { setBusy(false); }
  };
  const title = links.length === 1 && !cursor ? t("memoryPanel.notebook.one") : t("memoryPanel.notebook.many", { count: `${links.length}${cursor ? "+" : ""}` });
  return <AskCard title={title} label={title}>
    {links.map(link => <AskItem key={link.id}>
      <p className="text-[14px] font-medium break-words">{nameOf(link)}</p>
      <p className="mt-0.5 text-[12.5px] text-ink-secondary">{link.selection.topic ? `${link.selection.topic}. ` : ""}{link.error === "MEMORY_IMPORT_REVIEW_CONFLICT" ? t("memorySettings.changes.conflict") : importSentence(link.error, t("memorySettings.changes.attention"))}</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        {canReview && <button type="button" className={strongButton} onClick={onReview}>{t("memoryPanel.notebook.review")}</button>}
        <button type="button" className={lineButton} disabled={busy} onClick={() => void stop(link)}>{t("memoryPanel.notebook.stop")}</button>
      </div>
    </AskItem>)}
    {error && <p role="alert" className="px-3 py-2 text-[12.5px] text-danger">{error}</p>}
    {cursor && <div className="px-3 py-2"><button type="button" className={lineButton} onClick={() => void load(cursor)}>{t("memoryPanel.showMore")}</button></div>}
  </AskCard>;
}
