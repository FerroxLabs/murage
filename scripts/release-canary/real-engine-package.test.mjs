import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const cli = fileURLToPath(new URL("../smoothness/real-engine.mjs", import.meta.url));
const sha = "a".repeat(40);
const metadata = JSON.stringify({ murageSourceSha: sha });

function runCanary(usePackage) {
  const root = mkdtempSync(join(tmpdir(), "canary-package-"));
  try {
    const app = join(root, "already-unpacked");
    const name = "Murage-fixture.AppImage";
    const staged = join(root, name);
    const out = join(root, "out");
    const bytes = `#!/bin/sh
set -eu
[ "$1" = --appimage-extract ]
mkdir -p squashfs-root/resources
printf '%s' '${metadata}' > squashfs-root/resources/package.json
printf '%s' "$0" > squashfs-root/resources/package-origin
`;
    mkdirSync(join(app, "resources"), { recursive: true });
    writeFileSync(join(app, "resources", "package.json"), metadata);
    writeFileSync(join(app, "resources", "package-origin"), "already unpacked");
    writeFileSync(staged, bytes, { mode: 0o755 });
    const replaceStaged = join(root, "replace-staged.mjs");
    // Let the real copy finish, then model the staged file changing before the CLI reads it again.
    writeFileSync(replaceStaged, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const copyFileSync = fs.copyFileSync;
      fs.copyFileSync = (source, ...args) => {
        copyFileSync(source, ...args);
        if (source === process.env.SMOOTH_PACKAGE_FILE) fs.appendFileSync(source, '\\n# restaged\\n');
      };
      syncBuiltinESMExports();
    `);
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex", "auth.json"), "{}");
    writeFileSync(join(root, "codex"), "#!/bin/sh\necho 'fixture 1.0'\n", { mode: 0o755 });
    mkdirSync(join(root, "scripts", "smoothness"), { recursive: true });
    // Stop at the provider boundary. The release CLI still copies, extracts, selects the app and writes its receipt.
    writeFileSync(join(root, "scripts", "smoothness", "smooth.mjs"), `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { SMOOTH_APP_DIR: app, SMOOTH_OUT: out } = process.env;
      writeFileSync(join(out, 'origin'), readFileSync(join(app, 'resources', 'package-origin')));
      writeFileSync(join(out, 'results-codex.json'), JSON.stringify({ scenarios: { realEngine: { status: 'NOT-RUN' } } }));
    `);
    const child = spawnSync(process.execPath, ["--import", replaceStaged, cli, "codex"], {
      cwd: root, encoding: "utf8",
      env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, TMPDIR: root, TREE_SHA: sha,
        SMOOTH_APP_DIR: app, SMOOTH_OUT: out, ...(usePackage ? { SMOOTH_PACKAGE_FILE: staged } : {}) },
    });
    const verdict = JSON.parse(readFileSync(join(out, "real-engine-codex.json"), "utf8"));
    const origin = readFileSync(join(out, "origin"), "utf8");
    return { exit: child.status, origin: origin === staged ? "staged input" : basename(origin),
      status: verdict.status, package: verdict.package, expected: { name, sha256: createHash("sha256").update(bytes).digest("hex") } };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the release CLI unpacks the private package it hashes even if an app dir is supplied", () => {
  const { expected, ...actual } = runCanary(true);
  expect(actual).toEqual({ exit: 1, status: "NOT-RUN", origin: expected.name, package: expected });
});

test("the app-dir-only nightly CLI writes no package identity", () => {
  const { expected, ...actual } = runCanary(false);
  expect(actual).toEqual({ exit: 1, status: "NOT-RUN", origin: "already unpacked", package: null });
});
