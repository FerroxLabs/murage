// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H12 (LEDGER-1026, Sean 12-01 audit-fixes-public-history): Murage says "2,000+ apps". Pass bar: 0 "1,500+" hits in
// what ships. This gate fails on any stated count below 2,000 followed by "+" that names the apps catalog in any
// wording ("1,500+ apps", "1,500+ other apps", "1,500+ rows" of the All apps list), and on any bare "1,500+".
// Scanned: src, server, shared, electron, library, release-notes, apps (docs site), cloudflare and README.md, code
// comments included. Not scanned: tests (they feed the live count made-up totals). OWNED_ELSEWHERE names a hit another
// product owns (owner first); each entry must still match a hit, so the gate fails once the owner fixes it until the
// entry is removed. The live count the panel shows comes from
// the service and is rounded down (src/lib/app-catalog.ts appCountParts), so it is true whatever it says.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ROOTS = ["src", "server", "shared", "electron", "library", "release-notes", "apps", "cloudflare", "README.md"];
const OWNED_ELSEWHERE = {
  // Owner: MurageSite (legal texts are generated from the murage-site pages; CP JSON FREEZE: control-plane changes go
  // through MurageCloud lanes only). Ledger H12 names MurageSite as co-owner.
  "cloudflare/control-plane/src/legal-docs.generated.ts:21: 1,600+ other apps": "MurageSite",
};
const SKIP_DIRS = new Set(["node_modules", ".wrangler", "dist", "build", ".next", ".vite", "coverage", "test-results"]);
const TEXT = /\.(?:ts|tsx|mts|mjs|js|cjs|json|md|mdx|yaml|yml|html|txt)$/;
const TEST = /\.(?:test|spec)\.|[\\/]__fixtures__[\\/]/;
const MINIMUM = 2000;

/** Every low catalog count in `text`, as "line: claim". */
export function lowCountClaims(text) {
  const found = [];
  const claim = /\b(\d{1,3}(?:,\d{3})+|\d+)\+(?:\s+(?:other|connected|more|apps'?)){0,2}\s+(?:apps|rows)\b|\b1,5\d\d\+/gi;
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(claim)) {
      const count = Number((match[1] ?? match[0].slice(0, -1)).replaceAll(",", ""));
      if (count < MINIMUM) found.push(`${index + 1}: ${match[0]}`);
    }
  });
  return found;
}

function* files(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) { if (TEXT.test(path) && !TEST.test(path)) yield path; return; }
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    yield* files(join(path, entry.name));
  }
}

describe("H12 claims gate: Murage states 2,000+ apps", () => {
  it("no file that ships states a catalog count below 2,000", () => {
    const low = [];
    for (const root of ROOTS) for (const file of files(join(ROOT, root))) {
      for (const hit of lowCountClaims(readFileSync(file, "utf8"))) low.push(`${relative(ROOT, file)}:${hit}`);
    }
    expect(low.filter((hit) => !(hit in OWNED_ELSEWHERE))).toEqual([]);
    for (const hit of Object.keys(OWNED_ELSEWHERE)) expect(low, `${hit}: fixed by its owner, remove the entry`).toContain(hit);
  });

  it("reads a count the way people write it", () => {
    expect(lowCountClaims("The catalog: 1,500+ apps.")).toEqual(["1: 1,500+ apps"]);
    expect(lowCountClaims("Gmail, Slack and\n1,600+ other apps")).toEqual(["2: 1,600+ other apps"]);
    expect(lowCountClaims("1999+ connected apps")).toEqual(["1: 1999+ connected apps"]);
    expect(lowCountClaims('A windowed list for "All apps": 1,500+ rows, of which')).toEqual(["1: 1,500+ rows"]);
    expect(lowCountClaims("the live count (1,500+)")).toEqual(["1: 1,500+"]);
    expect(lowCountClaims("2,000+ apps, 2,000+ rows, and Zapier connects 9,000+ apps")).toEqual([]);
    expect(lowCountClaims("{count}+ apps, 1,500 cards, 300 apps")).toEqual([]);
  });
});
