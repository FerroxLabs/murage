// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SU08 (SWEEP-1210 uideadend): a file saved to Files could only be removed by deleting its whole conversation. Through the Files HTTP
// adapter the route in server/index.ts hands every /api/artifacts request to (artifactsRequest), DELETE on one saved file removes its row
// and its stored copy, keeps a copy another saved file still uses, never touches the original, and refuses a caller without the file's scope.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { artifactsRequest, initializeArtifacts, registerArtifact, type ArtifactAccess } from "./artifacts.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [], databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) { try { db.close(); } catch {} } for (const root of roots.splice(0)) removeTempDirSync(root); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "murage-artifact-del-")); roots.push(root);
  const workspace = join(root, "workspace"), storage = join(root, "artifact-files"); mkdirSync(workspace);
  const db = new DatabaseSync(join(root, "messages.db")); databases.push(db); initializeArtifacts(db);
  const access: ArtifactAccess = { owner: true, scopes: [{ botId: "bot", botName: "Research bot", threadId: "thread", runId: "run", workspaceRoot: workspace }] };
  writeFileSync(join(workspace, "private.txt"), "the wrong file");
  writeFileSync(join(workspace, "same-a.txt"), "shared words"); writeFileSync(join(workspace, "same-b.txt"), "shared words");
  return { workspace, storage, db, access };
}
const request = (f: ReturnType<typeof fixture>, method: string, path: string, access = f.access) => artifactsRequest(f.db, f.storage, { method, path }, access);

it("SU08: DELETE removes the saved file's row and its stored copy; the original stays", () => {
  const f = fixture();
  const saved = registerArtifact(f.db, f.storage, { botId: "bot", threadId: "thread", relativePath: "private.txt" }, f.access);
  expect(readdirSync(f.storage)).toHaveLength(1);
  const removed = request(f, "DELETE", `/api/artifacts/${saved.id}`);
  expect(removed.status).toBe(200);
  expect(request(f, "GET", `/api/artifacts/${saved.id}`).status).toBe(404);
  expect((request(f, "GET", "/api/artifacts").body as { total: number }).total).toBe(0);
  expect(readdirSync(f.storage)).toHaveLength(0);
  expect(existsSync(join(f.workspace, "private.txt"))).toBe(true);
});

it("SU08: a stored copy another saved file shares is kept; the last one removes it", () => {
  const f = fixture();
  const a = registerArtifact(f.db, f.storage, { botId: "bot", threadId: "thread", relativePath: "same-a.txt" }, f.access);
  const b = registerArtifact(f.db, f.storage, { botId: "bot", threadId: "thread", relativePath: "same-b.txt" }, f.access);
  expect(a.sha256).toBe(b.sha256);
  expect(request(f, "DELETE", `/api/artifacts/${a.id}`).status).toBe(200);
  expect(readdirSync(f.storage)).toHaveLength(1);
  expect(request(f, "GET", `/api/artifacts/${b.id}/download`).status).toBe(200);
  expect(request(f, "DELETE", `/api/artifacts/${b.id}`).status).toBe(200);
  expect(readdirSync(f.storage)).toHaveLength(0);
});

it("SU08: a caller without the file's scope, or not the owner, cannot delete it", () => {
  const f = fixture();
  const saved = registerArtifact(f.db, f.storage, { botId: "bot", threadId: "thread", relativePath: "private.txt" }, f.access);
  expect(request(f, "DELETE", `/api/artifacts/${saved.id}`, { owner: true, scopes: [] }).status).toBe(404);
  expect(request(f, "DELETE", `/api/artifacts/${saved.id}`, { ...f.access, owner: false }).status).toBe(404);
  expect(request(f, "GET", `/api/artifacts/${saved.id}`).status).toBe(200);
  expect(readdirSync(f.storage)).toHaveLength(1);
});
