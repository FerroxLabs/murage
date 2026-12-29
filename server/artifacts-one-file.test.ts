// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F7: the Files list asked for one exact file (path with botId and threadId) gives every saved copy of that file and of no
// other, and is refused to the same callers as the whole list. Through the adapter server/index.ts hands /api/artifacts to.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { ArtifactPage, ArtifactQuery } from "../shared/artifacts.ts";
import { artifactsRequest, initializeArtifacts, registerArtifact, type ArtifactAccess } from "./artifacts.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [], databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) { try { db.close(); } catch {} } for (const root of roots.splice(0)) removeTempDirSync(root); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "murage-artifact-file-")); roots.push(root);
  const own = join(root, "own"), other = join(root, "other"), storage = join(root, "artifact-files"); mkdirSync(own); mkdirSync(other);
  const db = new DatabaseSync(join(root, "messages.db")); databases.push(db); initializeArtifacts(db);
  const scope = (threadId: string, workspaceRoot: string, botId = "bot") => ({ botId, botName: "Research bot", threadId, workspaceRoot });
  const access: ArtifactAccess = { owner: true, scopes: [scope("a", own), scope("b", own), scope("elsewhere", other)] };
  const save = (threadId: string, relativePath: string, content: string) => {
    writeFileSync(join(threadId === "elsewhere" ? other : own, relativePath), content);
    return registerArtifact(db, storage, { botId: "bot", threadId, relativePath }, access).id;
  };
  const ask = (query: ArtifactQuery, as: ArtifactAccess = access) => { const answer = artifactsRequest(db, storage, { method: "GET", path: "/api/artifacts", query }, as); return { status: answer.status, page: answer.body as ArtifactPage }; };
  return { save, ask, access };
}
const plan = { botId: "bot", threadId: "a", path: "plan.md" };

it("F7: every saved copy of exactly this file, from any chat that works in the same folder, and of nothing else", () => {
  const f = fixture();
  const first = f.save("a", "plan.md", "one"), second = f.save("b", "plan.md", "two");
  f.save("a", "old-plan.md", "another file"); f.save("a", "PLAN.md.txt", "another file"); f.save("elsewhere", "plan.md", "another folder");
  const { status, page } = f.ask(plan);
  expect(status).toBe(200);
  expect(page.items.map(item => item.id).sort()).toEqual([first, second].sort());
  expect(page.total).toBe(2);
  expect(f.ask({ ...plan, threadId: "elsewhere" }).page.total).toBe(1);
  expect(f.ask({ botId: "bot", threadId: "a" }).page.total).toBe(3);
});
it("F7: a chat the caller has no scope for gives nothing, and a copy from such a chat is left out", () => {
  const f = fixture(); f.save("a", "plan.md", "one"); f.save("b", "plan.md", "two");
  expect(f.ask({ ...plan, threadId: "nobody" }).page).toMatchObject({ items: [], total: 0 });
  expect(f.ask({ ...plan, botId: "other" }).page).toMatchObject({ items: [], total: 0 });
  expect(f.ask(plan, { owner: true, scopes: f.access.scopes.slice(0, 1) }).page.total).toBe(1);
  expect(f.ask(plan, { owner: true, scopes: [] }).page.total).toBe(0);
  // Without this chat's own folder there is no telling which file is meant: nothing, never every copy of the chat.
  const { threadId: _, ...wide } = f.access.scopes[0]!;
  expect(f.ask({ botId: "bot", threadId: "a" }, { owner: true, scopes: [wide] }).page.total).toBe(1);
  expect(f.ask(plan, { owner: true, scopes: [wide] }).page).toMatchObject({ items: [], total: 0 });
});
it("F7: a caller who is not the owner is refused as for the whole list", () => {
  const f = fixture(); f.save("a", "plan.md", "one");
  expect(f.ask(plan, { ...f.access, owner: false }).status).toBe(404);
});
it("F7: a file without its chat, or no file name, is an invalid filter", () => {
  const f = fixture();
  expect([f.ask({ path: "plan.md" }).status, f.ask({ botId: "bot", path: "plan.md" }).status, f.ask({ ...plan, path: "" }).status]).toEqual([400, 400, 400]);
});
