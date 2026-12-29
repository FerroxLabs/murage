// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const main = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8');
const start = main.indexOf('  const upgrade=backupScheduleHost?.pendingUpgrade();');
const end = main.indexOf('  if (app.isPackaged && backupDispatch.route==="recovery")', start);

// SE22, desktop backup decision 68dbe6166f5. A fresh old build returns to work without replaying the installer.
test.each(['win32', 'linux'])('SE22: %s retires an interrupted update without a recovery page or dialog', async platform => {
  assert.ok(start > 0 && end > start);
  const upgrade = { phase: 'install-requested', candidate: { version: '1.0.26' } };
  const calls = [];
  await runInNewContext(`(async () => { ${main.slice(start, end)} })()`, {
    process: { platform, argv: [] }, BACKUP_MODE_ARGUMENT: '--backup-mode',
    app: { getVersion: () => '1.0.25' },
    ensureDesktopUpdater: checks => { calls.push(['updater', checks]); return {}; },
    backupScheduleHost: {
      pendingUpgrade: () => upgrade,
      abandonRequestedInstall: (version, request) => calls.push(['retire', version, request]),
      completeReturn: () => calls.push(['return']),
    },
    showDesktopRecovery: () => calls.push(['recovery']),
    dialog: { showErrorBox: () => calls.push(['box']), showMessageBox: () => calls.push(['box']) },
  });
  assert.deepEqual(calls, [['updater', false], ['retire', '1.0.25', upgrade], ['return']]);
});
