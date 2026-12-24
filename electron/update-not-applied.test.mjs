// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SE22: on Windows and Linux, an update requested before the backup that did not install opened the Backup mode page
// with an "Update paused" box over it: "contact support" with no contact, and "before returning to your workspace" while the page
// said Return to workspace. main.mjs's own pending-upgrade step and its own showDesktopRecovery run as written; the window, the
// dialog and the backup host are stand-ins. The page's sentence carries the code and the real next step, and no box is shown.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { updateRecoveryWords } from './update-recovery-copy.mjs';
const main = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8');

function slice(from, to) {
  const start = main.indexOf(from);
  assert.ok(start > 0, `main.mjs keeps ${from}`);
  return main.slice(start, main.indexOf(to, start));
}
// Names main.mjs reads that this fixture does not provide resolve to stand-ins that record each call; the ones the step decides on
// are explicit. The recorded calls are checked too, so a box shown through a helper this fixture does not name still fails.
function scope(known, unknownCalls) {
  return new Proxy(known, {
    has: (target, name) => typeof name === 'string' && (name in target || !(name in globalThis)),
    get: (target, name) => name === Symbol.unscopables ? undefined : name in target ? target[name] : (...args) => { unknownCalls.push({ name, args }); },
    set: (target, name, value) => { target[name] = value; return true; },
  });
}

test('SE22: an update that did not install shows one page sentence with the code and Check for updates, and no box', async () => {
  const boxes = [], pages = [];
  const words = updateRecoveryWords('en');
  const known = {
    process: { platform: 'win32', argv: [] }, path, LOG_DIR: '/fixture/logs', words: undefined,
    updateRecoveryWords,
    dialog: { showErrorBox: (title, message) => boxes.push(`${title}: ${message}`), showMessageBox: async (box) => { boxes.push(box.message); return { response: 0 }; } },
    backupScheduleHost: { pendingUpgrade: () => ({ phase: 'install-requested', candidate: { version: '1.0.26' } }), internalStatus: () => ({ phase: 'idle' }) },
    ensureDesktopUpdater: () => ({}), startupSplash: null, recoveryWindow: null, memoryUpgradeBlocked: null, desktopDataDir: null, desktopShutdownStarted: false,
    returnAuthority: {}, updateRequester: null, deferredStartup: { presented() {}, begin() { return {}; } }, desktopStartup: new Promise(() => {}),
    openInstallationRecoveryWindow: (options) => { pages.push(options.context); return { window: { isDestroyed: () => false }, loaded: new Promise(() => {}) }; },
    app: { getVersion: () => '1.0.25', getLocale: () => 'en', on() {} },
  };
  const unknownCalls = [];
  const env = scope(known, unknownCalls);
  const showDesktopRecovery = new Function('env', `with (env) { ${slice('function showDesktopRecovery(', '\nfunction ')}\n return showDesktopRecovery; }`)(env);
  known.showDesktopRecovery = showDesktopRecovery;
  const step = slice('  const upgrade=backupScheduleHost?.pendingUpgrade();', '\n  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))');
  await new Function('env', `with (env) { return (async () => { ${step} })(); }`)(env);
  assert.equal(pages.length, 1, 'the Backup mode page is shown');
  assert.equal(pages[0].backupMode, true);
  assert.deepEqual(boxes, [], 'no box over the page');
  const boxLike = unknownCalls.filter(({ name, args }) => /box|dialog|alert|notif|paused/i.test(name)
    || args.some((arg) => typeof arg === 'string' && /update paused|contact support/i.test(arg)));
  assert.deepEqual(boxLike, [], 'no box through a helper this fixture does not name');
  assert.ok(pages[0].reason.startsWith(words['update-not-applied']), pages[0].reason);
  assert.match(pages[0].reason, /UPDATE_NOT_APPLIED/);
  assert.match(pages[0].reason, /Settings, About & help, Check for updates/);
  assert.doesNotMatch(pages[0].reason, /contact support/);
});
