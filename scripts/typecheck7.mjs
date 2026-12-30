// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: build tooling owns compiler partitions and budgets; CI owns runner allocation.
//
// TypeScript 7 as a second checker. It never emits and never builds the app: builds and `pnpm typecheck` stay on the
// workspace's own TypeScript. It lives in tools/typecheck7 with its own lockfile, so its `tsc` command and its
// packages never reach the app's tree. The caps and the 70% rule of ci/typecheck-budgets.json hold here too.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import url from 'node:url';
import { budgets, checkPeak, root } from './typecheck-budget.mjs';

const install = 'pnpm --dir tools/typecheck7 --ignore-workspace install --frozen-lockfile';
const compiler = path.join(root, 'tools/typecheck7/node_modules/typescript/lib/getExePath.js');

/** The programs `pnpm typecheck` and the production build check, unless named on the command line. */
export const defaultPrograms = () => [...budgets.groups.full, ...budgets.groups.production, 'companion-build'];

async function run(exe, name) {
  const entry = budgets.programs[name];
  if (!entry) throw new Error(`Unrecorded TypeScript program: ${name}`);
  const child = spawn(exe, ['-p', path.join(root, entry.config), '--noEmit', '--pretty', 'false', '--extendedDiagnostics'], { cwd: root });
  let output = '', peakKiB = 0;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  // Linux keeps the process high-water mark in /proc; elsewhere the compiler's own "Memory used" is what there is.
  const sample = () => {
    try { peakKiB = Math.max(peakKiB, Number(/VmHWM:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, 'utf8'))?.[1] ?? 0)); } catch { /* not Linux, or already gone */ }
  };
  const timer = setInterval(sample, 50);
  const status = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); })
    .finally(() => clearInterval(timer));
  const findings = output.split(/\r?\n/).filter(line => /(^|\): )error TS\d+:/.test(line));
  const reportedKiB = Number(/^Memory used:\s+(\d+)K/m.exec(output)?.[1] ?? 0);
  const peakMiB = Math.max(peakKiB, reportedKiB) / 1024;
  for (const line of findings) console.log(line);
  console.log('TYPECHECK7_MEASUREMENT ' + JSON.stringify({ program: name, capMiB: entry.capMiB, peakMiB, findings: findings.length, status }));
  checkPeak(peakMiB, entry.capMiB);
  if (status !== 0 && !findings.length) console.log(output);
  return status === 0;
}

export async function main(args = process.argv.slice(2)) {
  if (!fs.existsSync(compiler)) throw new Error(`TypeScript 7 is not installed. Run: ${install}`);
  const { default: getExePath } = await import(url.pathToFileURL(compiler).href);
  const exe = getExePath({ fs, module, path, url });
  const failed = [];
  for (const name of args.length ? args : defaultPrograms()) if (!await run(exe, name)) failed.push(name);
  if (failed.length) throw new Error(`TypeScript 7 failed: ${failed.join(', ')}`);
}

if (process.argv[1] && import.meta.url === url.pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
