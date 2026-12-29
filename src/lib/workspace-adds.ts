// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Files on their way into a chat's folder ("Upload files" and a drop on the Files panel). The queue lives outside the
// panel, so a copy goes on when the panel closes. One file at a time and in order; the server never
// replaces a file, so a name that is taken comes back as a question.
import { queues } from "./workspace-uploads";
export { stopWorkspaceUploads } from "./workspace-uploads";
import { useSyncExternalStore } from "react";
import { WORKSPACE_ADD_MAX_BYTES, WORKSPACE_FILES_ROUTES, type WorkspaceAddResult, type WorkspaceScopeRef } from "../../shared/workspace-files";
import { languageCode } from "@/lib/i18n";
import { workspaceUrl } from "@/lib/files-view";
import { desktopSurfaceHeaders, ensureDesktopSurfaceSecret } from "@/lib/live-events";
import { workspaceApi } from "@/lib/workspace-pane";
import type { DroppedFile } from "@/lib/project-drop";

/** Why a file was not added. `unfinished`: the copy broke off and the folder has no file of that name. `unheard`: it broke off
 * and nobody could look. */
export type AddProblem = "too-large" | "kept-name" | "dot-name" | "bad-name" | "no-folder" | "no-write" | "not-here" | "unfinished" | "unheard";
interface Batch { id?: string; folderId?: string; ended?: boolean }
export interface AddRow {
  id: string;
  file: File;
  /** The open destination directory. */
  directory: string;
  batch: Batch;
  path: string;
  state: "waiting" | "sending" | "added" | "failed" | "clash" | "notice";
  warning?: WorkspaceAddResult["warning"] | "unheard";
  /** Bytes sent so far. */
  sent: number;
  problem?: AddProblem;
  reason?: string;
  /** Where it is now, once added. */
  relativePath?: string;
  addedAt?: number;
  /** A small picture of a picture. */
  thumb?: string;
  keepBoth?: boolean;
  uploadId?: string;
}
export interface Adds { rows: readonly AddRow[]; busy: boolean; skipped?: string[] }

/** Sends one file. Resolves with the server's answer; rejects with its code, or with none when no answer came. */
export type SendFile = (scope: WorkspaceScopeRef, relativePath: string, file: File, onSent: (bytes: number) => void, signal: AbortSignal, uploadId: string, directory: string, batch: Batch) => Promise<WorkspaceAddResult>;
export class AddRefused extends Error {
  readonly code: string | null; readonly status: number;
  constructor(code: string | null, status: number, message?: string) { super(message ?? code ?? "no answer"); this.code = code; this.status = status; }
}

const destination = ({ directory, path }: AddRow) => directory ? `${directory}/${path}` : path;

/** fetch has no progress for what it sends, so this is an XMLHttpRequest with the same headers. */
export const sendWorkspaceFile: SendFile = async (scope, relativePath, file, onSent, signal, uploadId, directory, batch) => {
  if (!batch.id && batch.folderId) {
    try {
      const start = await workspaceApi(workspaceUrl(WORKSPACE_FILES_ROUTES.add, scope, { directory }),
        { method: "POST", headers: { "x-murage-folder": batch.folderId }, signal }) as { batchId: string; folderId: string };
      batch.id = start.batchId; batch.folderId = start.folderId;
    } catch (error) {
      const failure = error as { code?: string; status?: number; message?: string };
      throw new AddRefused(failure.code ?? null, failure.status ?? 0, failure.message);
    }
  }
  const { id, folderId } = batch;
  if (!id || !folderId) throw new AddRefused("root-changed", 409);
  await ensureDesktopSurfaceSecret();
  return new Promise((done, fail) => {
    const request = new XMLHttpRequest();
    request.open("PUT", workspaceUrl(WORKSPACE_FILES_ROUTES.add, scope, { path: relativePath, uploadId, directory }));
    request.setRequestHeader("x-murage-folder", folderId);
    request.setRequestHeader("x-murage-batch", id);
    for (const [name, value] of Object.entries({ "content-type": "application/octet-stream", "x-murage-surface": "desktop", ...desktopSurfaceHeaders() })) request.setRequestHeader(name, value);
    request.upload.onprogress = event => onSent(event.loaded);
    request.onload = () => {
      let body: { code?: unknown; error?: unknown } & Partial<WorkspaceAddResult> = {};
      try { body = JSON.parse(request.responseText) as typeof body; } catch { /* not ours: no code */ }
      if (request.status === 201 && body?.uploadId === uploadId && body.relativePath === relativePath && body.bytes === file.size) done(body as WorkspaceAddResult);
      else fail(new AddRefused(typeof body?.code === "string" ? body.code : null, request.status, body?.code === "unsafe-drive" && typeof body.error === "string" ? body.error : undefined));
    };
    request.onerror = request.onabort = request.ontimeout = () => fail(new AddRefused(null, 0));
    signal.addEventListener("abort", () => request.abort(), { once: true });
    if (signal.aborted) fail(new AddRefused(null, 0)); else request.send(file);
  });
};

const PROBLEMS: Record<string, AddProblem> = {
  "too-large": "too-large", "private-file": "kept-name", "invalid-path": "bad-name", "root-changed": "no-folder", "scope-unavailable": "no-folder", "unavailable": "no-folder",
  "write-failed": "no-write", "quota-exceeded": "no-write", "workspace-read-only": "no-write", "linked-file": "no-write", "no-dedicated-workspace": "no-folder", "remote-workspace": "no-folder",
};
/** The ones a second press may put right. */
export const canRetry = (problem: AddProblem | undefined, keepBoth = false) => problem === "unfinished" || (problem === "unheard" && !keepBoth) || problem === "no-write";

/** What the server would refuse by its name alone, said without sending a byte. */
function nameProblem(path: string): AddProblem | undefined {
  const parts = path.split("/");
  if (parts.some(part => part.startsWith("."))) return "dot-name";
  if (/[\\\u0000-\u001f\u007f:]/.test(path) || parts.length !== 1 || !path || path.length > 255) return "bad-name";
}

/** name (2).ext, then (3): the way a file copied into a project gets a free name. */
export function numberedPath(path: string, attempt: number): string {
  if (attempt < 2) return path;
  const dot = path.lastIndexOf("."), at = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return `${path.slice(0, at)} (${attempt})${path.slice(at)}`;
}

/** A 64 px picture as a data address: a home's page policy allows no blob pictures. Null when this browser can't draw it. */
export async function pictureThumb(file: File): Promise<string | undefined> {
  if (!/^image\/(png|jpeg|gif|webp|bmp|avif|heic|heif)$/.test(file.type) || typeof createImageBitmap !== "function") return undefined;
  try {
    const picture = await createImageBitmap(file), side = Math.min(picture.width, picture.height), canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    canvas.getContext("2d")!.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, 64, 64);
    picture.close();
    return canvas.toDataURL("image/jpeg", 0.8);
  } catch { return undefined; }
}

const EMPTY: Adds = { rows: [], busy: false };
export const scopeKey = (scope: WorkspaceScopeRef) => `${scope.botId}\n${scope.threadId}`;

export class WorkspaceAdds {
  private state = EMPTY;
  private listeners = new Set<() => void>();
  private running: { id: string; stop: AbortController } | null = null;
  private readonly scope: WorkspaceScopeRef; private readonly send: SendFile; private readonly receipt: typeof workspaceApi;
  constructor(scope: WorkspaceScopeRef, send: SendFile = sendWorkspaceFile, receipt = workspaceApi) { this.scope = scope; this.send = send; this.receipt = receipt; }

  readonly get = (): Adds => this.state;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(rows: readonly AddRow[], skipped = this.state.skipped) {
    this.state = { rows, skipped, busy: rows.some(row => row.state === "waiting" || row.state === "sending") };
    for (const listener of this.listeners) listener();
  }
  private patch(id: string, change: Partial<AddRow>) { this.set(this.state.rows.map(row => (row.id === id ? { ...row, ...change } : row))); }

  dismissSkipped() { this.set(this.state.rows, []); }
  add(directory: string, files: readonly DroppedFile[], folderId?: string, skipped: string[] = []) {
    const batch = { folderId };
    // Something new to add: the last lot's finished rows are ordinary files of the folder by now.
    const kept = !files.length || this.state.busy ? this.state.rows : this.state.rows.filter(row => row.state !== "added");
    const rows = files.map(({ path, file }): AddRow => {
      const problem = nameProblem(path) ?? (file.size > WORKSPACE_ADD_MAX_BYTES ? "too-large" : undefined);
      return { id: crypto.randomUUID(), file, directory, batch, path, sent: 0, state: problem ? "failed" : "waiting", ...(problem ? { problem } : {}) };
    });
    this.set([...kept, ...rows], [...(this.state.skipped ?? []), ...skipped]);
    void (async () => { for (const row of rows.slice(0, 24)) { const thumb = await pictureThumb(row.file); if (thumb) this.patch(row.id, { thumb }); } })();
    void this.run();
  }
  retry(id: string) {
    const row = this.state.rows.find(item => item.id === id);
    if (!row || row.state !== "failed" || !canRetry(row.problem, row.keepBoth)) return;
    this.patch(id, { state: "waiting", problem: undefined, reason: undefined, sent: 0 });
    void this.run();
  }
  /** Yours is added beside the one that is there, under the next free number. */
  keepBoth(taken = this.state.rows) { this.set(this.state.rows.map(row => (row.state === "clash" && taken.includes(row) ? { ...row, state: "waiting", keepBoth: true, sent: 0 } : row))); void this.run(); }
  dropClashes(taken = this.state.rows) { this.set(this.state.rows.filter(row => row.state !== "clash" || !taken.includes(row))); }
  /** Off the list, or stopped when it is not added yet. */
  remove(id: string) { if (this.running?.id === id) this.running.stop.abort(); else this.set(this.state.rows.filter(row => row.id !== id)); }
  cancelRest() { this.set(this.state.rows.filter(row => row.state !== "waiting")); this.running?.stop.abort(); }
  stopForChange() {
    const stopped = this.state.rows.filter(row => row.state === "waiting");
    this.running?.stop.abort("chat");
    this.set(this.state.rows.map(row => row.state === "waiting" ? { ...row, state: "failed", problem: "unfinished" } : row));
    return stopped.map(row => row.path);
  }
  leave() { if (!this.state.busy) this.set(this.state.rows.filter(row => row.state !== "added")); }

  private end(batch: Batch) {
    batch.ended = true;
    this.set(this.state.rows.map(row => {
      if (row.batch !== batch || row.state === "notice") return row;
      if (row.problem === "unheard") return { ...row, state: "notice", warning: "unheard" };
      if (row.state === "added") return { ...row, state: "notice", warning: "unverified" };
      return { ...row, state: "failed", problem: "no-folder" };
    }));
  }
  async verify(directory: string, rows = this.state.rows) {
    let valid = true;
    for (const batch of new Set(rows.filter(row => row.directory === directory && row.state !== "notice" && row.problem !== "no-folder").map(row => row.batch))) {
      if (!batch.id) continue;
      try {
        const result = await this.receipt(workspaceUrl(WORKSPACE_FILES_ROUTES.add, this.scope, { directory }),
          { headers: { "x-murage-batch": batch.id } }) as { batchId: string; folderId: string; uploads: [string, string][] };
        if (result.batchId === batch.id && result.folderId === batch.folderId) {
          const live = new Set(result.uploads?.map(([id, path]) => id + "/" + path));
          const stale = new Set(rows.filter(row => row.batch === batch && row.state === "added" && !live.has(row.uploadId + "/" + row.relativePath)).map(row => row.id));
          if (stale.size) {
            this.set(this.state.rows.map(row => stale.has(row.id) ? { ...row, state: "notice", warning: "unverified" } : row));
            valid = false;
          }
          continue;
        }
      } catch (error) {
        if ((error as { code?: string }).code !== "root-changed") throw error;
      }
      this.end(batch);
      valid = false;
    }
    return valid;
  }

  private async run() {
    if (this.running) return;
    for (;;) {
      const row = this.state.rows.find(item => item.state === "waiting");
      if (!row) return;
      const stop = new AbortController();
      this.running = { id: row.id, stop };
      this.patch(row.id, { state: "sending" });
      const change = await this.copy(row, stop.signal);
      this.running = null;
      if (change) this.patch(row.id, change);
      else this.remove(row.id);
      if (row.batch.ended || change?.problem === "no-folder" || change?.warning === "folder-changed") this.end(row.batch);
    }
  }

  private async copy(row: AddRow, stop: AbortSignal): Promise<Partial<AddRow> | null> {
    const wanted = destination(row), size = row.file.size;
    for (let attempt = row.keepBoth ? 2 : 1; ; attempt++) {
      const target = numberedPath(wanted, attempt), uploadId = crypto.randomUUID();
      const unheard: Partial<AddRow> = { state: "failed", problem: "unheard", uploadId, relativePath: target,
        reason: row.keepBoth && languageCode() === "en" ? "Look in Files first" : undefined };
      const confirmed = (result: WorkspaceAddResult): Partial<AddRow> => {
        if (result?.uploadId !== uploadId || result.relativePath !== target || result.bytes !== size) return unheard;
        if (result.warning) return { state: "notice", relativePath: target, warning: result.warning };
        return { state: "added", uploadId, relativePath: target, addedAt: Date.now(), sent: size };
      };
      try {
        const result = await this.send(this.scope, target, row.file, bytes => {
          // A redraw for every packet would be hundreds a second.
          const shown = this.state.rows.find(item => item.id === row.id)?.sent ?? 0;
          if (bytes >= row.file.size || bytes - shown >= row.file.size / 100) this.patch(row.id, { sent: Math.min(bytes, row.file.size) });
        }, stop, uploadId, row.directory, row.batch);
        return confirmed(result);
      } catch (error) {
        const refused = error instanceof AddRefused ? error : new AddRefused(null, 0);
        if (refused.code === "already-exists") {
          if (row.keepBoth && attempt < 100 && !stop.aborted) continue;
          return { state: "clash" };
        }
        if (refused.code) return stop.aborted && stop.reason !== "chat" ? null : { state: "failed", problem: PROBLEMS[refused.code] ?? "no-write", reason: refused.code === "unsafe-drive" ? refused.message : undefined };
        // The server hides these routes from a caller who may not use them.
        if (refused.status === 403 || refused.status === 404) return { state: "failed", problem: "not-here" };
        if (stop.aborted && stop.reason !== "chat") return null;
        // A listing cannot distinguish our upload from a concurrent writer.
        try {
          const receipt = await this.receipt(workspaceUrl(WORKSPACE_FILES_ROUTES.add, this.scope, { path: target, uploadId, directory: row.directory }), { headers: row.batch.id ? { "x-murage-batch": row.batch.id } : undefined });
          return confirmed(receipt as WorkspaceAddResult);
        } catch (error) {
          if ((error as { code?: string }).code === "root-changed") row.batch.ended = true;
          return unheard;
        }
      }
    }
  }
}

export function workspaceAdds(scope: WorkspaceScopeRef): WorkspaceAdds {
  const key = scopeKey(scope);
  let adds = queues.get(key);
  if (!adds) queues.set(key, adds = new WorkspaceAdds({ botId: scope.botId, threadId: scope.threadId }));
  return adds;
}
const nothing = { get: () => EMPTY, subscribe: () => () => {} };
export function useWorkspaceAdds(scope: WorkspaceScopeRef | null): Adds {
  const adds = scope ? workspaceAdds(scope) : nothing;
  return useSyncExternalStore(adds.subscribe, adds.get, adds.get);
}
