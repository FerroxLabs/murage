// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Files, "Download" for the kinds the panel cannot read as text: one file's own bytes, as they are. The same folder, path and owner
// checks as reading a file; the bytes come from the very file that was checked, and always as a download, never as a page.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, read } from "node:fs";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { join } from "node:path";
import type { WorkspaceScopeRef } from "../shared/workspace-files.ts";
import { workspaceRevisionOf, WORKSPACE_REVISION_CONTENT_MAX_BYTES } from "./workspace-revision.ts";
import { artifactSourceFingerprint } from "./artifacts.ts";
import type { DelegatedResult } from "./route-delegation.ts";
import { WorkspaceFileError, nativeWorkspaceFile, type WorkspaceFilesDeps } from "./workspace-files.ts";

export function downloadWorkspaceFile(deps: WorkspaceFilesDeps, request: { scope: WorkspaceScopeRef; relativePath: string }): DelegatedResult {
  const file = nativeWorkspaceFile(deps, request);
  const changed = () => new WorkspaceFileError("revision-conflict", "This file changed while it was being read. Try again.");
  let fd: number;
  try { fd = openSync(join(file.root, ...file.relativePath.split("/")), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { throw changed(); }
  try {
    // A name swapped for another file or a link after the check does not have this identity.
    const stat = fstatSync(fd);
    if (!stat.isFile() || artifactSourceFingerprint(stat) !== file.identity) throw changed();
    const headers = {
      "cache-control": "no-store", "content-type": "application/octet-stream", "x-content-type-options": "nosniff",
      "content-disposition": "attachment", "content-length": String(stat.size),
    };
    const content = stat.size <= WORKSPACE_REVISION_CONTENT_MAX_BYTES ? Buffer.alloc(stat.size) : undefined;
    const verify = () => {
      const current = nativeWorkspaceFile(deps, request);
      if (current.revision !== file.revision) throw changed();
      if (content) {
        const sent = workspaceRevisionOf(file.root, file.relativePath, stat, content);
        if (!sent.ok || sent.revision !== file.revision) throw changed();
      }
      if (artifactSourceFingerprint(fstatSync(fd)) !== file.identity || current.identity !== file.identity) throw changed();
    };
    if (stat.size === 0) { verify(); closeSync(fd); return { status: 200, headers, bytes: new Uint8Array() }; }
    const readChunk = promisify(read);
    async function* chunks() {
      for (let at = 0; at < stat.size;) {
        const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size - at));
        const { bytesRead } = await readChunk(fd, buffer, 0, buffer.length, at);
        if (!bytesRead) throw changed();
        at += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    }
    // A client can accept Content-Length bytes before it sees a later stream error.
    const stream = Readable.from((async function* () {
      const sent = content ? undefined : createHash("sha256");
      let at = 0;
      for await (const chunk of chunks()) {
        sent?.update(chunk);
        if (content) chunk.copy(content, at);
        at += chunk.length;
        if (at === stat.size) {
          verify();
          if (sent) {
            // Large revisions carry metadata only. Even two writes in one clock tick must agree.
            const current = createHash("sha256");
            for await (const part of chunks()) current.update(part);
            if (!sent.digest().equals(current.digest())) throw changed();
            verify();
          }
        }
        yield chunk;
      }
    })(), { objectMode: false });
    stream.once("close", () => closeSync(fd));
    return { status: 200, headers, stream };
  } catch (error) { closeSync(fd); throw error; }
}
