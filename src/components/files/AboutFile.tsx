// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "About this file" under an opened file: the facts the folder has, and nothing it does not (no author). Where the folder is, is
// asked when the fold is opened.
import { useEffect, useState } from "react";
import { fileWhenFull, formatFileSize, workspaceUrl, type ApiCall } from "@/lib/files-view";
import { fileName } from "@/lib/workspace-pane";
import { t } from "@/lib/i18n";
import { WORKSPACE_FILES_ROUTES, type WorkspaceRootInfo, type WorkspaceScopeRef } from "../../../shared/workspace-files";

export function AboutFile({ scope, relativePath, bot, api, bytes, modifiedAt, now, canSave }: {
  scope: WorkspaceScopeRef; relativePath: string; bot: string; api: ApiCall; bytes?: number; modifiedAt?: number; now: number; canSave: boolean;
}) {
  const [root, setRoot] = useState<WorkspaceRootInfo | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void (api(workspaceUrl(WORKSPACE_FILES_ROUTES.root, scope), { signal: controller.signal }) as Promise<WorkspaceRootInfo>)
      .then(info => { if (!controller.signal.aborted && info.state === "ready") setRoot(info); }, () => { /* no answer: the row is left out */ });
    return () => controller.abort();
    // The scope is named by its two ids; a new object for the same one must not ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.botId, scope.threadId, api]);
  const folders = relativePath.split("/").slice(0, -1);
  const rows: Array<[string, React.ReactNode]> = [
    [t("workspacePane.about.name"), fileName(relativePath)],
    ...(root ? [[t("workspacePane.about.where"), <>{[root.managed ? t("workspacePane.botFolder", { bot }) : t("workspacePane.chosenFolder"), ...folders].join(" / ")}{root.displayPath && <small>{root.displayPath}</small>}</>] as [string, React.ReactNode]] : []),
    ...(bytes === undefined ? [] : [[t("workspacePane.about.size"), formatFileSize(bytes)] as [string, string]]),
    ...(modifiedAt ? [[t("workspacePane.about.changed"), fileWhenFull(modifiedAt, now)] as [string, string]] : []),
    [t("workspacePane.about.copy"), `${t("workspacePane.about.live", { bot })}${canSave ? ` ${t("workspacePane.about.saveIt")}` : ""}`],
  ];
  return <dl className="fl-facts" data-testid="workspace-about">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
