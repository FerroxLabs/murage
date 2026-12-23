// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-fts5race (M14 witnesses); child runner added by q1026-memindex r7. Older-build side: 685e4130ed as shipped (read only).
// OPEN NO-OWNER none.
// Tests only: the 1.0.25 half of rollback-1025.ts in its own process, as a real 1.0.25 is (never inside the test worker).
// argv: <1.0.25 tree> <index path> <rows JSON>. The 1.0.25 index code opens the file, applies the rows, then prepareExit + close.
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const [tree, path, rows, word] = process.argv.slice(2);
const at = (file: string) => import(pathToFileURL(join(tree, "server", "memory", file)).href);
const { openTestIndex, put, closeSealed } = await at("testing/open-index.ts");
const { quarantineCounts, walTestHooks } = await at("index-wal.ts");
const aside = () => readdirSync(dirname(path)).filter(name => name.startsWith(`${basename(path)}.corrupt-`));
let heldWord = false, firstOpenTxnAt: number | undefined;
if (word) walTestHooks.afterFirstOpenTxn = () => {
  firstOpenTxnAt = performance.now();
  heldWord = aside().some(name => readFileSync(join(dirname(path), name)).includes(word));
};
const index = await openTestIndex(path);
const livedMs = firstOpenTxnAt === undefined ? -1 : Math.round(performance.now() - firstOpenTxnAt);
try { await put(index, JSON.parse(rows)); } finally { await closeSealed(index); }
console.log(`ROLLBACK-1025 ${JSON.stringify({ geometry: quarantineCounts.geometry, heldWord, left: aside().length, livedMs })}`);
