// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Validates the scoped CI confirmation input (VITEST_FILE) before any job uses it. Node built-ins only, so it runs before
// install. Both the quality and vitest jobs run it: vitest no longer waits on quality, so it cannot rely on quality's copy.
import assert from 'node:assert/strict';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
const selection = process.env.VITEST_FILE ?? '';
if (selection) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch', 'scoped tests require manual dispatch');
  const paths = selection.split('\n');
  assert.ok(paths.length <= 16, 'at most sixteen scoped paths are allowed');
  for (const file of paths) {
    const testFile = /^(server|electron|src|shared|companion|scripts)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.test\.(ts|mjs)$/.test(file);
    const testDirectory = /^(server|electron|src|shared|companion|scripts)(?:\/[A-Za-z0-9_-]+)+$/.test(file);
    assert.ok(testFile || testDirectory, 'vitest_file must contain repository-relative test files or directories');
    const stat = lstatSync(file);
    assert.ok((testFile && stat.isFile()) || (testDirectory && stat.isDirectory()), 'scoped path must be an existing test file or directory');
    const inside = relative(realpathSync('.'), realpathSync(file));
    assert.ok(inside && !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`), 'vitest_file escapes the checkout');
  }
  console.log(`Scoped CI confirmation: ${paths.join(', ')}; unaffected Vitest results are reused, not rerun.`);
}
