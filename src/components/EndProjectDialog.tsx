// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import type { LoadedLayerProps } from "./LazyOverlay";
import { t } from "@/lib/i18n";
import { type RefObject, useState } from "react";
import { projectClient, refreshProject } from "@/lib/use-project";
import { BOARD_BUTTON, ProjectBoardDialog } from "./ProjectBoardDialog";
import "./project-board.css";
export default function EndProjectDialog({ layerLifecycle,native,groupId,hasBoard,onClose,returnFocusRef}:{groupId:string;hasBoard?:boolean;onClose:()=>void;returnFocusRef?:RefObject<HTMLElement|null>} & { layerLifecycle?: LoadedLayerProps; native?: boolean }) {
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  async function end(){if(busy)return;setBusy(true);const result=await projectClient.end(groupId);if(result.ok){await refreshProject(groupId);onClose();}else setError(result.reason);setBusy(false);}
  return <ProjectBoardDialog size={440} native={native} layerLifecycle={layerLifecycle} title={t("ux.face-g3.end")} onClose={onClose} returnFocusRef={returnFocusRef}
    actions={<>
      <button type="button" className={BOARD_BUTTON} data-kind="quiet" onClick={onClose}>{t("ux.face-g3.keep")}</button>
      <button type="button" className={BOARD_BUTTON} data-kind="primary" disabled={busy} onClick={end}>{t("projects.end.title")}</button>
    </>}>
    <p>{t(hasBoard ? "projects.end.effectsWithBoard" : "projects.end.effects")}</p>
    {error && <p role="alert">{error}</p>}
  </ProjectBoardDialog>;
}
