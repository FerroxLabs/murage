// SPDX-License-Identifier: AGPL-3.0-or-later
// The repository root is public. Internal working files (merge notes, review
// reports, open-question boards, agent scratch, mutant patches) must not land
// there. Every tracked top-level entry is named below; a new one needs a
// reviewed line here, which is the point: it forces the "is this public?" check.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const ALLOWED = new Set([
  // community, legal and contributor files
  "AGENTS.md", "CLA.md", "CODE_OF_CONDUCT.md", "CONTRIBUTING.md", "LICENSE", "LICENSES", "licenses", "NOTICE",
  "README.md", "SECURITY.md", "TRADEMARKS.md",
  // repository and tool configuration
  ".containerignore", ".gitattributes", ".github", ".gitignore", ".gitleaksignore", ".nvmrc", ".oxlintrc.json",
  "Containerfile", "Containerfile.dockerignore", "electron-builder.qualification.yml", "electron-builder.yml",
  "index.html", "package.json", "playwright.config.ts", "playwright.first-run.config.ts", "pnpm-lock.yaml",
  "pnpm-workspace.yaml", "tsconfig.build.json", "tsconfig.companion.build.json", "tsconfig.execspec.json",
  "tsconfig.json", "tsconfig.server.build.json", "tsconfig.server.json", "vite.config.ts",
  "vitest.mailtest.config.ts", "vitest.nightly.config.ts", "vitest.sv10-accept.config.ts", "vitest.wal.config.ts",
  "vitest.walguard.config.ts", "vitest.walprod.config.ts", "vitest.walrecovery.config.ts",
  // source, build, docs and test trees
  "apps", "bot-library", "brand", "build", "ci", "cloud-portal", "cloudflare", "companion", "deploy", "docs",
  "electron", "extensions", "gradle", "infra", "installer", "library", "native", "public", "release-notes",
  "scripts", "server", "shared", "skills", "skills-library", "src", "test", "testdata", "testing", "tests",
  "third_party", "tools",
  // read by tests today (scripts/launch-inventory, tool-identity-structure, signal g0-scrub,
  // memory killsuite/settings model, pip-claims, delegation-nohold); move them before dropping these lines
  "d5-files.txt", "codemap", "g0", "designs", "lanes",
]);

const tracked = () => {
  const run = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  expect(run.status, run.stderr).toBe(0);
  return [...new Set(run.stdout.split("\0").filter(Boolean).map((path) => path.split("/")[0]))].sort();
};

describe("public repository root", () => {
  it("tracks only reviewed top-level entries (no internal notes, boards or agent scratch)", () => {
    expect(tracked().filter((name) => !ALLOWED.has(name))).toEqual([]);
  });

  it("keeps the only lanes/ files a test reads, and nothing else under lanes/", () => {
    const run = spawnSync("git", ["ls-files", "-z", "--", "lanes"], { cwd: ROOT, encoding: "utf8" });
    expect(run.stdout.split("\0").filter(Boolean).sort()).toEqual([
      "lanes/pip/CLAIM-VOCABULARY.md",
      "lanes/release103/NOHOLD-DELEGATION.md",
      "lanes/release103/REPLY-WITHHELD-CONTRACT.md",
      "lanes/release103/REPLY-WITHHELD-SPLIT.md",
    ]);
  });
});
