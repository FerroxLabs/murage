// SPDX-License-Identifier: AGPL-3.0-or-later
// The pay modules load from source whichever one comes first. pay-press-guard.ts builds its guard source at load from the pay card's
// in-page read, and pay-card.ts -> pay-owner-step.ts -> browser-extension-service.ts -> pay-press-guard.ts is an import cycle: when
// the read lived in pay-card.ts, loading pay-card.ts or the executor first stopped at pay-press-guard.ts with a ReferenceError, so
// dev runs and every source-run test of the executor (browser-c3, corefix8, corefix10) failed before a single check.
// The cycle is exactly these five modules (pay-card, pay-owner-step, browser-extension-service, the executor and the guard); any other
// importer enters it through one of them, so one row per module covers every load order. Each row runs in a fresh node process, so no
// earlier import in this file can hide the order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENTRIES = ['server/pay-card.ts', 'server/pay-owner-step.ts', 'server/browser-extension-service.ts', 'server/browser-extension-executor.ts', 'server/pay-press-guard.ts'];

function loadFirst(entry) {
  const probe = `
    await import(${JSON.stringify(`./${entry}`)});
    const card = await import('./server/pay-card.ts');
    const guard = await import('./server/pay-press-guard.ts');
    const marker = 'const read=()=>{try{return String(' + card.PAY_PAGE_EXPRESSION + ');}';
    process.stdout.write(JSON.stringify({ read: card.PAY_PAGE_EXPRESSION.startsWith('(()=>{/*murage-pay-page*/'), inGuard: guard.PAY_PRESS_GUARD_SOURCE.includes(marker) }));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
}

for (const entry of ENTRIES) {
  test(`${entry} loaded first from source: the pay card's page read is defined and is the read the press guard runs`, () => {
    const run = loadFirst(entry);
    const failure = (run.stderr.match(/^\w*Error\b.*$/m) || [''])[0];
    assert.equal(run.status, 0, `loading ${entry} first failed: ${failure || run.stderr.slice(-400)}`);
    assert.deepEqual(JSON.parse(run.stdout), { read: true, inGuard: true });
  });
}
