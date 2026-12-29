// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F2: the search the Files panel sends while someone types (revisions=0) reads no file. Same matches, same callers.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";

const seen = vi.hoisted(() => ({ hashed: [] as string[] }));
vi.mock("./workspace-revision.ts", async original => {
  const real = await original<typeof import("./workspace-revision.ts")>();
  return { ...real, workspaceRevisionOf: (...args: Parameters<typeof real.workspaceRevisionOf>) => { seen.hashed.push(args[1]); return real.workspaceRevisionOf(...args); } };
});
const { workspaceFilesRoute } = await import("./workspace-files.ts");

let base: string, root: string, deps: Parameters<typeof workspaceFilesRoute>[1];
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-search-typing-"))); root = join(base, "data", "workspaces", "bot", "threads", "thread");
  mkdirSync(join(root, "reports"), { recursive: true }); writeFileSync(join(root, "reports", "report-a.md"), "a"); writeFileSync(join(root, "report-b.txt"), "b"); writeFileSync(join(root, "other.md"), "c");
  const bot = { id: "bot", name: "Research bot", threadId: "thread", resumeCursors: {}, tasks: [{ threadId: "thread", cwd: root, resumeCursors: {} }] };
  deps = { dataDir: join(base, "data"), database: () => { throw new Error("a search must not use the database"); }, store: { bots: [bot], groups: [] } as never,
    artifactScopes: () => [{ botId: "bot", botName: bot.name, threadId: "thread", workspaceRoot: root }] };
  seen.hashed.length = 0;
});
afterEach(() => removeTempDirSync(base));
const ask = async (more = "", desktop = true) => {
  const url = new URL(`http://fixture/api/workspace-files/search?botId=bot&threadId=thread&query=report${more}`);
  const answer = await workspaceFilesRoute({ method: "GET", path: url.pathname, url, headers: {}, desktop, readBody: async () => undefined } as never, deps);
  return { status: answer.status, body: answer.body as { entries: Array<{ relativePath: string; revision?: string; bytes?: number }> } };
};

it("F2: the same matches with size and date, and no file is read for them", async () => {
  const plain = await ask();
  expect(plain.body.entries.map(entry => [entry.relativePath, typeof entry.revision])).toEqual([["report-b.txt", "string"], ["reports", "undefined"], ["reports/report-a.md", "string"]]);
  expect(seen.hashed.length).toBe(2);
  seen.hashed.length = 0;
  const typing = await ask("&revisions=0");
  expect(seen.hashed).toEqual([]);
  expect(typing.body.entries).toEqual(plain.body.entries.map(({ revision: _, ...entry }) => entry));
});
it("F2: any other value is refused, and a caller away from the computer learns nothing", async () => {
  expect((await ask("&revisions=1")).status).toBe(400);
  expect((await ask("&revisions=0", false)).status).toBe(404);
});
