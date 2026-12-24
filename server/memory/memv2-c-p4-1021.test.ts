// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: memory V2 lane C (revoke engine). Privacy invariant P4 (MEMORY-V2-DESIGN section 2): a window is closed only when its walk is
// proven. V2 adds no site that deletes a pending row and never changes started_lsn of a job that has left 'seeding'.
// (a) + (b) are structural: every site is pinned by file and enclosing top-level declaration, so a new one fails here and has to be argued.
// (c) is the same rule at run time, on a real file with the real schema: TEMP triggers (no persisted object) record every pending-row
// delete with its job's state at that moment, and every started_lsn change, while real revokes drain to the end.
// REWRITE-THIN (q1026-l5revokewalk, ruling 22476): the first P4-a pin, P4-b and P4-c asserted pending-row and cap machinery only and are
// deleted, as are the three P4-a site pins of the pending tables (SIMPLE witnesses: revoke-simple-1026.test.ts W3, W9, W10).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}
const FILES = sourceFiles(join(ROOT, "server")).map(path => ({ rel: relative(ROOT, path).split("\\").join("/"), lines: readFileSync(path, "utf8").split("\n") }));
const M = "server/memory/";

// ---- (a) the pending tables' delete sites. Base f6ae52c670 has exactly these; V2 adds none.
const deleting = (rel: string) => FILES.find(f => f.rel === rel)!.lines.some(l => /\bDELETE\b/.test(l));
/** Memory V2 modules that name a pending table only to hang connection-local TEMP triggers on it (the wake bus, lane C's memo shim, the
 * V5 window summary). Their rule is stricter than a pinned list and is asserted on its own below: every DELETE they hold is on a TEMP
 * `mem_*` table, none is templated, and none names a `memory_*` table. */
const TEMP_ONLY = [`${M}revoke-wake.ts`, `${M}wake.ts`, `${M}window-summary.ts`];
it("P4-a: the TEMP-trigger modules delete only from their own TEMP tables, never from a memory_* table and never by a templated name", () => {
  for (const rel of TEMP_ONLY) {
    const text = FILES.find(f => f.rel === rel)!.lines.join("\n");
    const targets = [...text.matchAll(/DELETE\s+FROM\s+([^\s;`"']+)/gi)].map(m => m[1]!);
    expect(targets.filter(target => !/^(?:temp\.)?mem_[a-z_]+$/.test(target)), rel).toEqual([]);
    expect(/DELETE\s+FROM\s+["'`[]?(?:main\.)?memory_/i.test(text), rel).toBe(false);
  }
  // each of them does hold such a delete or a DELETE trigger event, which is why `deleting` lists it
  expect(TEMP_ONLY.filter(rel => !deleting(rel))).toEqual([]);
});
