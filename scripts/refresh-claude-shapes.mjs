// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const shapePath = 'server/drivers/murage-exec.shapes';

// The PR job accepts only a patch number from the read-only preparation job.
// Shell code and even filenames from npm never enter the tree.
export function refreshedShapes(version, source = readFileSync(shapePath, 'utf8')) {
  const match = /^2\.1\.([1-9]\d{0,5})$/.exec(version);
  const header = /^# Checked 2\.1 patches: ([0-9 ]+)$/m.exec(source);
  if (!match || !header) throw new Error('Review the Claude builder before extending its supported versions');
  const patches = new Set(header[1].split(' '));
  patches.add(match[1]);
  const updated = source.replace(header[0], '# Checked 2.1 patches: ' + [...patches].join(' '));
  // Apply the reviewed failglob and guard segments to the corresponding
  // earlier forms, retaining the exact optional fields and Git Bash endings.
  const lines = new Set(updated.trimEnd().split('\n'));
  for (const line of lines) {
    if (!line.includes('shopt -u extglob ||') || !line.includes('NO_MAGIC_EQUAL_SUBST') || !line.includes('NO_EQUALS;')) continue;
    const current = line.replace('extglob ||', 'extglob failglob ||');
    lines.add(current);
    if (!line.startsWith('export TEMP=')) lines.add(current.replace(' && eval C', " && { 'rm-guard' } && eval C"));
  }
  return [...lines].join('\n') + '\n';
}

// Native CLIs pool the builder's literals. Recognize only the reviewed setup,
// never copy new executable text into W5 when the builder changes.
export function checkBuilder(binary, shapes) {
  const setup = String.raw`{ \builtin shopt -u extglob failglob`;
  const options = String.raw` || \builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST `;
  for (const word of [setup, options, 'NO_RC_QUOTES NO_EQUALS', 'NO_EQUALS; } >/dev/null 2>&1 || true',
    String.raw`\builtin unalias -- 'which'`, String.raw`\builtin unalias -- 'unsetenv'`,
    String.raw`\builtin shopt -s checkhash`, '__cc_lib_rest', 'pwd -PW 2>/dev/null >| ']) {
    if (!binary.includes(word)) throw new Error('Claude shell builder changed. Review the new setup before release.');
  }
  for (const option of ['NO_RC_QUOTES NO_EQUALS', 'NO_EQUALS']) {
    if (!shapes.includes(setup + options + option + '; } >P 2>&1 || true')) throw new Error('Claude shell setup is not listed');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const npm = (...args) => JSON.parse(execFileSync('npm', [...args, '--ignore-scripts', '--json'], { encoding: 'utf8' }));
  const version = npm('view', '@anthropic-ai/claude-code@latest', 'version');
  const shapes = refreshedShapes(version);
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'claude-builder-'));
  try {
    for (const platform of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
      const [pkg] = npm('pack', '--pack-destination', dir, `@anthropic-ai/claude-code-${platform}@${version}`);
      if (pkg.version !== version || !/^[\w.-]+\.tgz$/.test(pkg.filename)) throw new Error('Unexpected CLI package');
      const path = platform === 'win32-x64' ? 'package/claude.exe' : 'package/claude';
      checkBuilder(execFileSync('tar', ['-xOzf', join(dir, pkg.filename), path], { maxBuffer: 512 * 1024 * 1024 }), shapes);
    }
    writeFileSync(shapePath, shapes);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  } finally { safeWipeSync(dir, { noLinks: true }); }
}
