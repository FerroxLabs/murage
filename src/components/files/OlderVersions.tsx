// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Older versions" under an opened file: the saved copies of exactly this file, newest first. A copy that is
// the file as it is now is not an older version; it is on the page of all saved copies. No copies, or no answer: no fold.
import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { downloadSavedArtifact } from "../Files";
import { t } from "@/lib/i18n";
import { fileWhenFull, formatFileSize, type ApiCall } from "@/lib/files-view";
import type { Artifact, ArtifactPage } from "../../../shared/artifacts";
import { RestoreVersion } from "./RestoreVersion";
import type { FileRevision, WorkspaceScopeRef } from "../../../shared/workspace-files";
import { FlButton, Fold } from "./parts";

const FIRST = 5, MOST = 100;

export function OlderVersions({ scope, relativePath, api, stamp, now, onOpen, revision, disabled }: { revision?: FileRevision; disabled?: boolean; scope: WorkspaceScopeRef; relativePath: string; api: ApiCall; /** Changes when a version was saved here or the panel is read again. */ stamp: string; now: number; onOpen: (artifactId: string) => void }) {
  const key = `${scope.botId}\n${scope.threadId}\n${relativePath}`;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Artifact>();
  const download = async (item: Artifact) => {
    setFailed(undefined);
    setBusy(true);
    try { await downloadSavedArtifact(item); }
    catch { setFailed(item); }
    finally { setBusy(false); }
  };
  const label = t("workspacePane.downloadVersion");
  const [found, setFound] = useState<{ key: string; items: Artifact[]; more: boolean } | null>(null), [all, setAll] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void (api(`/api/artifacts?${new URLSearchParams({ botId: scope.botId, threadId: scope.threadId, path: relativePath, pageSize: String(MOST) })}`, { signal: controller.signal }) as Promise<Partial<ArtifactPage>>)
      // An older server does not know the exact file yet, so what is not this file is left out here too.
      .then(page => { if (controller.signal.aborted) return; const items = (Array.isArray(page?.items) ? page.items : []).filter(item => item.relativePath === relativePath && item.savedState === "available" && item.sourceState !== "current"); setFound({ key, items, more: (page?.total ?? 0) > MOST }); }, () => {});
    return () => controller.abort();
    // The key names the scope and the file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, api, stamp]);
  if (found?.key !== key || !found.items.length) return null;
  return (
    <Fold title={t("filesWorkspace.savedTitle")} count={found.more ? undefined : found.items.length}>
      <p className="text-[13px] text-ink-secondary">{t("ux.face-last3.kept")}</p>
      <ul className="fl-versions" data-testid="workspace-older-versions">
        {found.items.slice(0, all ? MOST : FIRST).map(item => {
          const when = fileWhenFull(item.createdAt, now);
          return <li key={item.id}><span>{when}</span><small>{formatFileSize(item.bytes)}</small><FlButton kind="quiet" small aria-label={t("workspacePane.openVersion", { when })} onClick={() => onOpen(item.id)}>{t("workspacePane.openWord")}</FlButton>
            <RestoreVersion artifact={item} api={api} revision={revision} disabled={disabled || busy} className="fl-btn" />
            <FlButton kind="quiet" small icon={Download} title={label} aria-label={`${label} · ${when}`} disabled={busy} onClick={() => void download(item)} />
          </li>;
        })}
      </ul>
      {failed && found.items.includes(failed) && <p role="alert" className="text-danger">{t("workspacePane.downloadFailed")}</p>}
      {!all && found.items.length > FIRST && <FlButton kind="quiet" small onClick={() => setAll(true)}>{t("artifactCard.showMore")}</FlButton>}
    </Fold>
  );
}
