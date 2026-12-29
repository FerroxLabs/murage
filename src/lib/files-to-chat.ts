// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Files of a chat's folder onto that chat's next message, as ordinary chips. Nothing is sent: the person still presses Send. Only
// into the chat the files belong to, and only while that chat's message box is on screen.
import { fileAttachment, pasteAttachment, type Attachment } from "@/lib/composer-attachments";
import { FOCUS_COMPOSER_EVENT } from "@/lib/composer-focus";
import { appendComposerDraftAttachments } from "@/lib/drafts";
import { composerReferenceTarget } from "@/lib/image-reference";
import { t } from "@/lib/i18n";
import type { WorkspaceRootInfo, WorkspaceScopeRef } from "../../shared/workspace-files";

/** More files than this become one chip. */
export const ASK_CHIPS = 4;

export interface ChatFile { relativePath: string; bytes: number }

export function fileChips(root: Pick<WorkspaceRootInfo, "displayPath">, files: readonly ChatFile[], folder: string): Attachment[] {
  const base = root.displayPath ?? "", sign = base.includes("\\") ? "\\" : "/";
  const at = (relativePath: string) => (base ? `${base.replace(/[\\/]$/, "")}${sign}${relativePath.split("/").join(sign)}` : relativePath);
  if (files.length <= ASK_CHIPS) return files.map(file => fileAttachment(file.relativePath.split("/").at(-1)!, at(file.relativePath), file.bytes));
  // One chip that names them all: the bot is told which files are meant, not only the folder.
  return [pasteAttachment(`${t("workspacePane.add.chip", { count: files.length.toLocaleString(), folder })}\n${files.map(file => at(file.relativePath)).join("\n")}`)];
}

/** Whether the chat's own message box is there to take them. */
export const canAskAbout = (scope: WorkspaceScopeRef): boolean => composerReferenceTarget(scope.threadId) !== undefined;

export async function askAboutFiles(scope: WorkspaceScopeRef, files: readonly ChatFile[], folder: string, root: Pick<WorkspaceRootInfo, "displayPath">): Promise<boolean> {
  const target = composerReferenceTarget(scope.threadId);
  if (!target || !files.length) return false;
  const kept = await appendComposerDraftAttachments(target.draftId, fileChips(root, files, folder), { keepInTab: true });
  if (kept) window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { botId: scope.botId } }));
  return kept;
}
