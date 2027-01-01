// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { WORKSPACE_FILES_ROUTES, type WorkspaceRootInfo, type WorkspaceScopeRef } from "../../shared/workspace-files";
import { api } from "@/state/store";
import { useCopyFeedback } from "@/lib/copy-text";
import { draftKey, useComposerDraft } from "@/lib/drafts";
import { StarterRepeat } from "./StarterRepeat";
import { word } from "@/lib/ember-start";
import { workspaceUrl } from "@/lib/files-view";
import { t } from "@/lib/i18n";
import { startConnect } from "@/lib/start-connect";
import { useWorkspaceAdds, workspaceAdds } from "@/lib/workspace-adds";

export default function StarterActions({ request, scope, text, refine }: { request: string; scope: WorkspaceScopeRef; text: string; refine: boolean }) {
  const { mark, copy } = useCopyFeedback();
  const [draft, , attachments] = useComposerDraft(draftKey(`bot:${scope.botId}:${scope.threadId}`));
  const [file, setFile] = useState<{ upload: File; text: string }>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const adds = useWorkspaceAdds(file ? scope : null).rows;
  // A tick after the save makes other words than the saved ones.
  const row = file?.text === text ? adds.find(item => item.file === file.upload) : undefined;
  const save = async () => {
    setSaving(true);
    setFailed(false);
    try {
      const root: WorkspaceRootInfo = await api(workspaceUrl(WORKSPACE_FILES_ROUTES.root, scope));
      if (root.state !== "ready" || !root.folderId) throw new Error();
      const next = new File([text], `Ember-${Date.now()}.md`, { type: "text/markdown" });
      workspaceAdds(scope).add("", [{ path: next.name, file: next }], root.folderId);
      setFile({ upload: next, text });
    } catch { setFailed(true); }
    finally { setSaving(false); }
  };
  return <>
  <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-ink-secondary">
    <button onClick={() => void copy(text)}>{mark === "copied" ? t("copy.copied") : mark === "failed" ? t("copy.failed") : t("common.copy")}</button>
    <button disabled={saving || row?.state === "waiting" || row?.state === "sending" || row?.state === "added"} onClick={() => void save()}>
      {word("saveF")}
    </button>
    {row?.state === "added" && <span role="status">{t("markdownEditor.status.saved")} · {row.relativePath}</span>}
    {(failed || row && ["failed", "notice", "clash"].includes(row.state)) && <span role="alert">{t("markdownEditor.status.notSaved")}</span>}
    {refine && <button disabled={!!draft || !!attachments.length}
      onClick={() => startConnect({ ...scope, text: word("refine") }, "ready")}>{word("refine")}</button>}
  </div>
  {refine && <StarterRepeat botId={scope.botId} request={request} />}
  </>;
}
