// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import "@/lib/face-last3-words";
import { t } from "@/lib/i18n";
import type { ApiCall } from "@/lib/files-view";
import { probeWorkspaceRevision, tabKey } from "@/lib/workspace-pane";
import type { Artifact } from "../../../shared/artifacts";
import { isFileRevision, WORKSPACE_FILES_ROUTES, type FileRevision, type SaveReceipt } from "../../../shared/workspace-files";

// A saved preview can cover a still-mounted viewer of the same workspace file.
export const fileRestored = new EventTarget();

export function RestoreVersion({ artifact, api, disabled, revision, onRestored, className }: {
  artifact: Artifact; api: ApiCall; disabled?: boolean; revision?: FileRevision; onRestored?: () => void; className: string;
}) {
  const [status, setStatus] = useState<"idle" | "saving" | "done" | "error">("idle");
  const { botId, threadId, relativePath, sourceState } = artifact;
  if (artifact.savedState !== "available" || (sourceState !== "changed" && sourceState !== "missing")) return null;
  const restore = async () => {
    setStatus("saving");
    const scope = { botId, threadId };
    try {
      let baseRevision: FileRevision | null | undefined = revision;
      if (!baseRevision) {
        const probe = await probeWorkspaceRevision(api, scope, relativePath);
        if (sourceState === "missing" && probe.state === "missing") baseRevision = null;
        else if (sourceState === "changed" && probe.state === "found" && isFileRevision(probe.entry.revision)) baseRevision = probe.entry.revision;
        else { setStatus("error"); return; }
      }
      const requestId = crypto.randomUUID();
      const saved = await api(WORKSPACE_FILES_ROUTES.restore, { method: "POST",
        body: JSON.stringify({ scope, relativePath, baseRevision, requestId, artifactId: artifact.id }) }) as SaveReceipt;
      if (saved.requestId !== requestId || saved.scope.botId !== botId || saved.scope.threadId !== threadId ||
          saved.relativePath !== relativePath || saved.previousRevision !== baseRevision || !isFileRevision(saved.revision) ||
          (baseRevision && saved.revision !== baseRevision && !saved.artifactId)) { setStatus("error"); return; }
      setStatus("done");
      fileRestored.dispatchEvent(new Event(tabKey(saved)));
      onRestored?.();
    } catch { setStatus("error"); }
  };
  return <>
    <button type="button" className={className} title={t("ux.face-last3.kept")} onClick={() => void restore()}
      disabled={disabled || status === "saving"}>{t("ux.face-last3.restore")}</button>
    {status === "done" && <small role="status">{t("ux.face-last3.restored")}</small>}
    {status === "error" && <small role="alert" className="text-danger">{t("ux.face-last3.check")}</small>}
  </>;
}
