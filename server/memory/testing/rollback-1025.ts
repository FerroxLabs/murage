// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-fts5race (M14 witnesses, page DESIGN-FTS5DRAIN-1026 FIXTURE line). Older-build side: 685e4130ed as shipped (read only).
// OPEN NO-OWNER none.
// Tests only: the rollback half of the M14 fixture. The 1.0.25 build itself (685e4130ed: its own index.ts, index-wal.ts, postings.ts and
// testing/open-index.ts, its own module state) opens an index file this build wrote, writes one kept record and forgets one, then closes
// the way its helper exit leaves the file. Its tree: FTS5_V1025_TREE (an extracted `git archive 685e4130ed server shared src scripts electron testing package.json` as a
// .memv2-compat-old* directory inside this checkout, so the same node_modules resolve and the WAL test transform leaves it as it shipped),
// else extracted here from git. Never a skip: a run that cannot reach the older build fails.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { safeWipeSync } from "../../testing/safe-wipe.mjs";

export const V1025 = "685e4130ed30dbd083ecdd9b7d0dfe34b896a7e2";
let extracted: string | undefined;
export function v1025Tree(): string {
  const given = process.env.FTS5_V1025_TREE ?? (existsSync(".r25/server/memory/index.ts") ? ".r25" : undefined);
  if (given) {
    const dir = resolve(given);
    if (dir !== resolve(".r25") && (!dir.startsWith(resolve(".") + "/") || !/\/\.memv2-compat-old[^/]*$/.test(dir))) throw new Error("M14 fixture: expected .r25 or a .memv2-compat-old* directory inside the checkout");
    if (!existsSync(join(dir, "server", "memory", "index.ts"))) throw new Error(`M14 fixture: ${dir} holds no ${V1025} server tree`);
    return dir;
  }
  if (extracted) return extracted;
  const checkout = resolve("."), dir = join(checkout, ".memv2-compat-old-1025-" + process.pid);
  mkdirSync(dir, { recursive: true }); extracted = dir;
  process.once("exit", () => safeWipeSync(dir, { within: checkout }));
  execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["archive", V1025, "server", "shared", "src", "scripts", "electron", "testing", "package.json"], { maxBuffer: 1 << 30 }) });
  return dir;
}

export interface Row1025 { id: string; scopeId: string; text: string }
interface ReleasedCopy { geometry: number; heldWord: boolean; left: number; livedMs: number }
async function openWith1025(path: string, kept: Row1025, forget: Row1025, word?: string): Promise<ReleasedCopy> {
  const rows = [{ ...kept, version: 1, deleted: false }, { ...forget, version: 1, deleted: true }];
  const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-transform-types", "--no-warnings",
    fileURLToPath(new URL("./rollback-1025-child.ts", import.meta.url)), v1025Tree(), path, JSON.stringify(rows), ...(word ? [word] : [])], { maxBuffer: 1 << 24 });
  const result = stdout.split("\n").find(line => line.startsWith("ROLLBACK-1025 "));
  if (!result) throw new Error("The 1.0.25 index did not report its rollback");
  return JSON.parse(result.slice("ROLLBACK-1025 ".length)) as ReleasedCopy;
}

/** The authentic 1.0.25 index opens the pre-key file in place, writes kept and forgets the other entry. */
export async function rollBackWith1025(path: string, kept: Row1025, forget: Row1025): Promise<{ postings: boolean; postingFts: boolean }> {
  await openWith1025(path, kept, forget);
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const has = (name: string) => Boolean(raw.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name));
    return { postings: has("postings"), postingFts: has("posting_fts") };
  } finally { raw.close(); }
}

export function releaseWith1025(path: string, kept: Row1025, forget: Row1025, word: string): Promise<ReleasedCopy> {
  return openWith1025(path, kept, forget, word);
}
