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
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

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
  const claim = /\b(\d{1,3}(?:[,.\u202f]\d{3})+|\d+)\+(?:\s+(?:other|connected|more|apps'?)){0,2}\s+(?:apps|rows)\b|\b1,5\d\d\+/gi;
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(claim)) {
      const count = Number((match[1] ?? match[0].slice(0, -1)).replace(/[,.\u202f]/g, ""));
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
      for (const hit of lowCountClaims(readFileSync(file, "utf8"))) low.push(`${relative(ROOT, file).split(sep).join("/")}:${hit}`);
    }
    expect(low.filter((hit) => !(hit in OWNED_ELSEWHERE))).toEqual([]);
    for (const hit of Object.keys(OWNED_ELSEWHERE)) expect(low, `${hit}: fixed by its owner, remove the entry`).toContain(hit);
  });

  it("reads a count the way people write it", () => {
    expect(lowCountClaims("The catalog: 1,500+ apps.")).toEqual(["1: 1,500+ apps"]);
    expect(lowCountClaims("Gmail, Slack and\n1,600+ other apps")).toEqual(["2: 1,600+ other apps"]);
    expect(lowCountClaims("1.600+ Apps")).toEqual(["1: 1.600+ Apps"]);
    expect(lowCountClaims("2.600+ Apps, 2 600+ apps")).toEqual([]);
    expect(lowCountClaims("1999+ connected apps")).toEqual(["1: 1999+ connected apps"]);
    expect(lowCountClaims('A windowed list for "All apps": 1,500+ rows, of which')).toEqual(["1: 1,500+ rows"]);
    expect(lowCountClaims("the live count (1,500+)")).toEqual(["1: 1,500+"]);
    expect(lowCountClaims("2,000+ apps, 2,000+ rows, and Zapier connects 9,000+ apps")).toEqual([]);
    expect(lowCountClaims("{count}+ apps, 1,500 cards, 300 apps")).toEqual([]);
  });
});

describe("C3-03 live app count release gate", () => {
  const release = parse(readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8"));
  const steps = release.jobs.prepare.steps;
  const gate = steps.find(step => step.id === "catalogue-claim");

  it.each([
    ["below the claim", 200, '{"total":1999,"oneClick":2001}', 1, "1999 apps; at least 2000 required"],
    ["at the claim", 200, '{"total":2000,"oneClick":1}', 0, "2000 apps verified"],
    ["above the claim", 200, '{"total":2079}', 0, "2079 apps verified"],
    ["invalid count", 200, '{"total":"2000"}', 1, "invalid app count"],
    ["invalid JSON", 200, "{", 1, "could not read the app count"],
    ["unavailable endpoint", 503, '{"total":3000}', 1, "HTTP 503"],
  ])("enforces the live total when %s", (_name, httpStatus, body, status, message) => {
    const fetchFixture = `globalThis.fetch = async (url) => {
      if (url !== "https://fluxrouter.ai/api/catalogue/apps-count") throw new Error("Unexpected URL");
      return new Response(${JSON.stringify(body)}, { status: ${httpStatus} });
    };`;
    const { status: actualStatus, stdout, stderr } = gate
      ? spawnSync(process.execPath, [
        `--import=data:text/javascript,${encodeURIComponent(fetchFixture)}`,
        ...gate.run.trim().split(/\s+/).slice(1),
      ], { cwd: ROOT, encoding: "utf8" })
      : { status: 0, stdout: "", stderr: "" };
    expect({ status: actualStatus, message: (stdout + stderr).includes(message) }).toEqual({ status, message: true });
  });

  it("runs before packaging and only when a release builds", () => {
    expect(steps.indexOf(gate)).toBeGreaterThan(steps.findIndex(step => step.id === "pin"));
    expect(gate.if).toBe("steps.pin.outputs.should_release == 'true'");
    expect(gate["continue-on-error"]).toBeUndefined();
  });
});
