import { useEffect, useRef, useState } from "react";

import { isPhoneClient } from "@/lib/phone-client";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { FolderTrustRecords } from "./FolderTrustRecords";
import type { FolderTrustRecordRow, FolderTrustResult } from "./FolderTrustNote";

/** The request that forgets one stored decision by its exact key (the server asks for no bot or folder). */
export const savedFolderTrustForgetPath = (key: string) => `/api/folder-trust?key=${encodeURIComponent(key)}`;

interface SavedPage {
  records: FolderTrustRecordRow[]; recordsNext: string | null; recordsTotal: number; recordsRevision: string;
  upstreamTrustFile?: string | null; upstreamDeclines?: string[]; upstreamUnreadable?: boolean; trustGeneration?: 1 | 2;
}

const asResult = (page: SavedPage): FolderTrustResult => ({
  subject: null,
  status: {
    gated: true, sources: [], record: null, upstreamStore: page.upstreamTrustFile ? "own" : "none", upstreamTrustFile: page.upstreamTrustFile ?? null,
    upstreamDeclines: page.upstreamDeclines ?? [], upstreamUnreadable: page.upstreamUnreadable ?? false, trustGeneration: page.trustGeneration ?? 2,
    records: page.records, recordsNext: page.recordsNext, recordsTotal: page.recordsTotal, recordsRevision: page.recordsRevision,
  },
});

/** Settings: every folder decision on this install (D5, 1.0.25). A folder is asked about once and the answer is kept for
 * good; this lists each answer with a Forget, so a Trust can be taken back. Folder decisions are made on the computer, so a
 * phone shows nothing. */
export function SavedFolderTrust({ phone = isPhoneClient() }: { phone?: boolean }) {
  const [result, setResult] = useState<FolderTrustResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const read = async (cursor?: string) => {
    const mine = ++seq.current;
    try {
      const page = await api(`/api/folder-trust?saved=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) as SavedPage;
      if (mine !== seq.current) return;
      setResult(current => {
        if (!cursor || !current || current.status.recordsRevision !== page.recordsRevision) return asResult(page);
        const rows = [...new Map([...(current.status.records ?? []), ...page.records].map(row => [row.key, row])).values()];
        return asResult({ ...page, records: rows });
      });
    } catch {
      if (mine === seq.current) cursor ? void read() : setResult(null);
    }
  };
  useEffect(() => { if (!phone) void read(); return () => { seq.current += 1; }; }, [phone]);
  const forget = async (key: string) => {
    setBusy(true);
    setError(null);
    try { await api(savedFolderTrustForgetPath(key), { method: "DELETE" }); } catch { setError(t("folderTrust.forgetError")); }
    setBusy(false);
    await read();
  };
  if (phone || !result || !(result.status.records?.length || result.status.upstreamDeclines?.length || result.status.upstreamUnreadable)) return null;
  // the list names itself ("Folders you decided on") and draws nothing while there is no answer to forget
  return (
    <section aria-label={t("folderTrust.decidedHeading")} data-setting-control="computer-folders-heading" data-testid="saved-folder-trust" className="flex flex-col gap-2 text-sm text-ink">
      {error && <p role="alert" className="text-danger">{error}</p>}
      <FolderTrustRecords results={[result]} busy={busy} onForgetKey={key => void forget(key)}
        onMore={() => { if (result.status.recordsNext) void read(result.status.recordsNext); }} />
    </section>
  );
}
