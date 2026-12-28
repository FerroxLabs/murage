import { settingsCover } from "@/lib/settings-frame";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useLayoutEffect, useRef, useState } from "react";
import type { LoadedLayerProps } from "./LazyOverlay";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import { api, useStore } from "@/state/store";
import { fromAnswer } from "@/state/answer-tag";
import { requestPage } from "@/state/page-intent";
import { Files, artifactNativeAction, type FilesOpenDetail } from "./Files";
import type { Artifact } from "../../shared/artifacts";
import type { WorkspaceScopeRef } from "../../shared/workspace-files";
import { t } from "@/lib/i18n";
import { MESSAGE_PAGE_SIZE } from "@/lib/scrollback";
import { ownerOfThread } from "@/lib/thread-owner";
import { BOX_DIALOG } from "./ui/BoxShell";

export function FilesDialog({ layerLifecycle, onClose: requestedClose, ...initial }: FilesOpenDetail & { layerLifecycle?: LoadedLayerProps; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), gate = useRef(false);
  const { state, dispatch } = useStore(), [error, setError] = useState<string>();
  const layer = useNativeDialogLayer(dialog, { name: "files-native", returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  const onClose = () => layer.dismiss(requestedClose);
  useLayoutEffect(() => { layer.show(); }, []);
  const source = (artifact: Artifact) => {
    const covered = settingsCover(state);
    if (covered) onClose(); // first: a question about settings cannot be reached under this window
    leaveSettingsPage(() => void openSource(artifact, covered ? (message) => dispatch({ type: "error", message }) : setError));
  };
  const openSource = async (artifact: Artifact, fail: (message: string) => void) => {
    if (gate.current) return; gate.current = true; setError(undefined);
    try {
      const bot = state.bots.find(bot => bot.id === artifact.botId);
      if (!bot || !artifact.sourceConversationAvailable) throw new Error(t("files.sourceUnavailableRetained"));
      const group = (await ownerOfThread(state, artifact.threadId))?.group;
      if (group) {
        const result = await api(`/api/groups/${group.id}/tasks/${artifact.threadId}?messages=${MESSAGE_PAGE_SIZE}`, { method: "POST" });
        if (!result.group || result.group.threadId !== artifact.threadId) throw new Error(t("source.openError"));
        dispatch({ type: "groupPatched", origin: fromAnswer(result.group), group: result.group }); dispatch({ type: "select", id: group.id });
      } else {
        const intent = requestPage(dispatch, state, bot.id);
        const result = await api(`/api/bots/${bot.id}/tasks/${artifact.threadId}?messages=${MESSAGE_PAGE_SIZE}`, { method: "POST" });
        if (!result.bot || result.bot.threadId !== artifact.threadId) throw new Error(t("source.openError"));
        dispatch({ type: "taskSwitched", ...fromAnswer(result.bot), bot: result.bot, intent }); dispatch({ type: "select", id: bot.id });
      }
      onClose();
    } catch (reason) { fail(reason instanceof Error ? reason.message : t("source.openError")); } finally { gate.current = false; }
  };
  const native = artifactNativeAction();
  // Open beside chat (F4-T3): the pane names the file by the browsed
  // conversation's scope and the listed relative path. The selected
  // conversation is left alone — a tab carries its own scope — and the
  // dialog closes so the pane is what the owner sees next.
  const openInPane = (scope: WorkspaceScopeRef, relativePath: string, mode: "preview" | "edit") => {
    dispatch({ type: "workspacePane", action: { type: "open", scope, relativePath, mode } });
    onClose();
  };
  const showPane = (scope: WorkspaceScopeRef) => {
    onClose(); // first: a question about settings cannot be reached under this window
    leaveSettingsPage(() => {
      dispatch({ type: "workspacePane", action: { type: "show" } });
      if (scope.botId !== state.selectedId) dispatch({ type: "select", id: scope.botId });
    });
  };
  // The folder shown belongs to whichever conversation Files is browsing now,
  // not the one it was opened from, so Show folder can never open another
  // conversation's workspace.
  const reveal = window.muragebox?.revealWorkspace ? (botId: string, threadId: string) => window.muragebox!.revealWorkspace!(botId, threadId) : undefined;
  return <dialog ref={dialog} data-box-content="Files" aria-label={t("files.title")} onCancel={event => { event.preventDefault(); onClose(); }} onClose={onClose} className={`${BOX_DIALOG} m-auto h-[min(900px,calc(0.92*var(--vvh,100dvh)))] w-[min(1050px,calc(100vw-24px))] rounded-2xl border border-hairline bg-panel p-0 text-ink shadow-2xl backdrop:bg-black/60`}>
    {error && <p role="alert" className="shrink-0 px-4 pt-3 text-[13px] text-danger">{error}</p>}
    <Files bots={state.bots} initialBotId={initial.botId} initialThreadId={initial.threadId} initialArtifactId={initial.artifactId} onClose={onClose} onSource={source}
      onRevealFolder={reveal ? scope => { void reveal(scope.botId, scope.threadId).catch(() => setError(t("files.workingFolderError"))); } : undefined}
      onOpenInPane={openInPane} onShowPane={showPane}
      onNativeAction={native ? async (artifact, action) => { try { await native(artifact, action); } catch (reason) { setError(reason instanceof Error ? reason.message : t("files.nativeActionError")); } } : undefined} />
  </dialog>;
}
