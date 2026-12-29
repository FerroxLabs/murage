// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A file of the chat's folder, its own bytes, saved where the person's downloads go.
import { desktopSurfaceHeaders, ensureDesktopSurfaceSecret } from "@/lib/live-events";
import { workspaceUrl } from "@/lib/files-view";
import { saveBlob } from "@/lib/save-file";
import { t } from "@/lib/i18n";
import { WORKSPACE_FILES_ROUTES, type WorkspaceScopeRef } from "../../shared/workspace-files";

async function ownBytes(scope: WorkspaceScopeRef, relativePath: string, signal?: AbortSignal): Promise<Response> {
  await ensureDesktopSurfaceSecret();
  let response: Response;
  try { response = await fetch(workspaceUrl(WORKSPACE_FILES_ROUTES.download, scope, { path: relativePath }), { redirect: "error", signal, headers: { "x-murage-surface": "desktop", ...desktopSurfaceHeaders() } }); }
  catch { throw new Error(t("workspacePane.downloadFailed")); }
  if (!response.ok) { const body = await response.json().catch(() => ({})) as { error?: unknown }; throw new Error(typeof body.error === "string" ? body.error : t("workspacePane.downloadFailed")); }
  return response;
}

export async function downloadWorkspaceFile(scope: WorkspaceScopeRef, relativePath: string): Promise<void> {
  const response = await ownBytes(scope, relativePath);
  // The bytes can still stop halfway; then nothing is saved.
  const blob = await response.blob().catch(() => { throw new Error(t("workspacePane.downloadFailed")); });
  if (response.headers.has("content-length") && blob.size !== Number(response.headers.get("content-length"))) throw new Error(t("workspacePane.downloadFailed"));
  await saveBlob(blob, relativePath.split("/").at(-1)!);
}

export class FileTooLarge extends Error {}
/** The bytes for a preview, never more than asked for: the server says the size of the very file it sends. */
export async function workspaceFileBytes(scope: WorkspaceScopeRef, relativePath: string, { signal, most }: { signal: AbortSignal; most: number }): Promise<Uint8Array> {
  const response = await ownBytes(scope, relativePath, signal);
  const size = Number(response.headers.get("content-length") ?? NaN);
  if (!(size <= most)) { void response.body?.cancel(); throw new FileTooLarge(relativePath); }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== size) throw new Error(t("workspacePane.downloadFailed"));
  return bytes;
}
