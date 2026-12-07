// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The public repository is a snapshot without the private history, and its
// nightly.yml/ci.yml restore the qualification test inputs with the command
// below. Run that exact command in a repository holding none of the private
// commits, whose origin serves nothing else: every input the reader tests
// open must resolve, and nothing may be fetched.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));

// The names server/afix-nlsym-a2-whitespace.test.ts, server/decision/no-limits-gnl-frozen.test.ts,
// server/drivers/no-limits-copy-inventory.test.ts, server/no-limits-afix-evidence.test.ts and
// scripts/windows/winbox-proof-audit.node-test.mjs open through archivedEvidencePath.
const READ_BY_TESTS = [
  "evidence/afix-nlsym-build-B3/implementation.patch.gz",
  "evidence/gnl/f6-0.diff", "evidence/gnl/f6-1.diff", "evidence/gnl/frozen-recapture.json",
  "evidence/nlsym-build-B/C3-QUALIFICATION.json", "evidence/nlsym-build-B/C3-REPORT.md",
  "evidence/nlsym-build-B/afix/probe-starting-commit.mjs", "evidence/nlsym-build-B/afix/starting-commit-mapping.json",
  "evidence/nlsym-build-B/afix/starting-commit-red.log",
  ...["C6-GREEN", "C6-first", "C6-typecheck", "C7a-GREEN", "C7a-first", "C7a-second", "pre-C6-RED"].map(name => `evidence/nlsym-build-C2/${name}.log`),
  "evidence/nolim-eng-r2/user-visible-english.json",
  ...["afix-audit-red", "afix-base-replay-red", "afix-mutant-child", "afix-mutant-discard-offenders", "afix-mutant-self-test",
    "afix-mutant-terminal", "afix-mutant-unknown-owner", "afix-mutant-workflow", "afix-reviewed-red"].map(name => `scripts/windows/evidence/${name}.log`),
  "scripts/windows/evidence/winbox-gate-verification.md",
].sort();

it("hosted CI restores every qualification test input from a public snapshot without fetching a commit", () => {
  const scratch = mkdtempSync(join(tmpdir(), "murage-public-snapshot-"));
  let archive;
  try {
    writeFileSync(join(scratch, "gitconfig"), "");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: join(scratch, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "MURAGE_EVIDENCE_ARCHIVE"]) delete env[key];
    const git = (...args) => {
      const result = spawnSync("git", args, { env, encoding: "utf8" });
      if (result.status !== 0) throw Error(`git ${args.join(" ")}: ${result.stderr}`);
    };
    // One parentless commit (the public side has no private ancestors), published to an origin that holds only it.
    const origin = join(scratch, "public.git"), snapshot = join(scratch, "snapshot.git");
    git("init", "-q", "--bare", origin);
    git("init", "-q", "--bare", snapshot);
    git("--git-dir", snapshot, "--work-tree", repository, "add", "--", "scripts/prepare-evidence-test-inputs.mjs");
    git("--git-dir", snapshot, "--work-tree", repository, "-c", "user.name=ci", "-c", "user.email=ci@ferroxlabs.invalid", "commit", "-q", "-m", "public snapshot");
    git("--git-dir", snapshot, "push", "-q", origin, "HEAD:refs/heads/main");
    git("--git-dir", snapshot, "remote", "add", "origin", origin);

    const run = spawnSync(process.execPath, ["scripts/prepare-evidence-test-inputs.mjs", "--allow-fetch"],
      { cwd: repository, env: { ...env, GIT_DIR: snapshot }, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    archive = run.stdout.trim();
    expect(readdirSync(archive, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => relative(archive, join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort()).toEqual(READ_BY_TESTS);
  } finally {
    if (archive) safeWipeSync(archive, { reason: "public snapshot test inputs" });
    safeWipeSync(scratch, { reason: "public snapshot repository" });
  }
});
