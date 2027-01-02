// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(join(repo, file), "utf8");

const INLINE_BEGIN = "// @inline begin shared/in-project.ts\n";
const INLINE_END = "\n// @inline end shared/in-project.ts";

const strip = (src: string) => {
  const lines = src.split("\n");
  let i = 0;
  while (i < lines.length && (lines[i]!.startsWith("//") || lines[i]!.trim() === "")) i++;
  return lines.slice(i).filter((line) => !/^import .* from ".*";$/.test(line)).map((line) => line.replace(/^export /, "")).join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(repo, dir))) {
    const rel = `${dir}/${name}`;
    if (name === "node_modules" || name.startsWith(".")) continue;
    if (statSync(join(repo, rel)).isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(rel);
  }
  return out;
}

describe("path resolution structure (APP-GRANT-FIXPLAN-r6 (b))", () => {
  it("the Pi gate's inline copy equals shared/in-project.ts", () => {
    const gate = read("server/drivers/pi-permission-gate.ts");
    const from = gate.indexOf(INLINE_BEGIN);
    const to = gate.indexOf(INLINE_END);
    expect(from).toBeGreaterThan(-1);
    expect(gate.slice(from + INLINE_BEGIN.length, to)).toBe(strip(read("shared/in-project.ts")));
  });

  it("a RealPath is minted only by realPathInOrder and realDir", () => {
    const own = read("shared/in-project.ts");
    expect(own).toMatch(/export function realPathInOrder\(/);
    expect(own).toMatch(/export function realDir\(/);
    expect(own).toMatch(/export function joinReal\(base: RealPath/);
    // inside the module, the cast appears only in the shared walk the two mints return through
    const casts = own.split("\n").filter((line) => /\bas (?:readonly )?RealPath\b/.test(line)).length;
    expect(casts).toBeGreaterThan(0);
    const elsewhere = [...sourceFiles("server"), ...sourceFiles("shared")]
      .filter((file) => file !== "shared/in-project.ts" && file !== "server/drivers/pi-permission-gate.ts")
      .filter((file) => /\bas (?:readonly )?RealPath\b|\bas unknown as RealPath\b/.test(read(file)));
    expect(elsewhere).toEqual([]);
  });

  it("the stop line's resolver is required, and the old fail-open forms are gone", () => {
    const stopLine = read("server/stop-line.ts");
    expect(stopLine).toMatch(/realpath: \(path: string\) => string \| null;/);
    expect(stopLine).not.toMatch(/realpath\?:/);
    expect(read("server/index.ts")).not.toMatch(/function stopLineRealpath\(/);
    expect(read("server/drivers/codex-hook.ts")).not.toMatch(/function placeAgainst\(/);
  });
});
