// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const excluded = new Set(["node_modules", ".git", "dist", "build", "dist-native", "evidence", "lane-evidence"]);
const sourceGlobs = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];

function unsafeEnvJsonParses(script: string): string[] {
  // On Windows PowerShell 5.1 ConvertFrom-Json writes an array as one object.
  // Enumerate it inside @(), before either counting or consuming the paths.
  const unwrapped = [...script.matchAll(/@\(\(\s*\$env:\w+\s*\|\s*ConvertFrom-Json\s*\)\s*\|\s*ForEach-Object\s*\{\s*\$_\s*\}\s*\)/gi)];
  return [...script.matchAll(/\$env:\w+\s*\|\s*ConvertFrom-Json\b/gi)]
    .filter(parse => !unwrapped.some(safe => safe.index! <= parse.index! && safe.index! + safe[0].length >= parse.index! + parse[0].length))
    .map(parse => parse[0]);
}

function sourcePaths(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return excluded.has(entry.name) || entry.name.startsWith(".") ? [] : sourcePaths(path);
    return entry.isFile() ? [path] : [];
  });
}

function matchingSourcePaths(): string[] {
  const omit = [...excluded, ".*"].map(dir => `:(exclude,glob)**/${dir}/**`);
  for (const mode of ["--untracked", "--no-index"]) {
    const result = spawnSync("git", ["grep", mode, "--exclude-standard", "-a", "-l", "-z", "-i", "-F", "-e", "ConvertFrom-Json", "--", ...sourceGlobs, ...omit], {
      cwd: root, encoding: "utf8", windowsHide: true,
    });
    if (result.status === 0) return result.stdout.split("\0");
  }
  return sourcePaths("");
}

function embeddedParsers(): Array<{ file: string; script: string }> {
  const files = matchingSourcePaths();
  return files.flatMap(file => {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) || /\.(?:test|node-test|spec)\./.test(file)) return [];
    const source = readFileSync(join(root, file), "utf8");
    if (!/ConvertFrom-Json/i.test(source)) return [];
    const scripts: Array<{ file: string; script: string }> = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const script = ts.isTemplateExpression(node) ? node.getText() : node.text;
        if (/\$env:\w+\s*\|\s*ConvertFrom-Json/i.test(script)) scripts.push({ file, script });
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    return scripts;
  });
}

it("rejects PS 5.1 nested arrays even when enumeration happens outside @()", () => {
  const parse = "$env:FIXTURE_PATHS | ConvertFrom-Json";
  expect(unsafeEnvJsonParses(`$paths = @(${parse})`)).toEqual([parse]);
  expect(unsafeEnvJsonParses(`@(${parse}) | ForEach-Object { Get-Item $_ }`)).toEqual([parse]);
  expect(unsafeEnvJsonParses(`@((${parse}) | ForEach-Object { $_ })`)).toEqual([]);
  expect(unsafeEnvJsonParses(`@((${parse}) | ForEach-Object { $_ }); @(${parse})`)).toEqual([parse]);
});

it("every embedded PowerShell env JSON array parser unwraps inside @() for PS 5.1", () => {
  const parsers = embeddedParsers();
  expect(parsers.map(({ file }) => file)).toEqual(expect.arrayContaining([
    "server/channels/signal/storage.ts", "server/channels/signal/service.ts",
  ]));
  expect(parsers.flatMap(({ file, script }) => unsafeEnvJsonParses(script).map(parse => `${file}: ${parse}`))).toEqual([]);
});

it("standalone Windows array readers unwrap manifests, phases and process receipts", () => {
  const readers: Record<string, number> = {
    "scripts/windows/parse-native.ps1": 1,
    "scripts/windows/job-check.ps1": 1,
    "scripts/win-gate/run-win-tests.ps1": 1,
    "scripts/windows/winbox-gate.ps1": 3,
  };
  for (const [file, count] of Object.entries(readers)) {
    const script = readFileSync(join(root, file), "utf8");
    expect(script.match(/@\(\(Get-Content[^\n]+?\| ConvertFrom-Json\) \| ForEach-Object \{ \$_ \}\)/g), file).toHaveLength(count);
    expect(script, file).not.toMatch(/@\(Get-Content[^\n]+?\| ConvertFrom-Json\)/);
  }
});
