// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { database, closeDatabase } from '../database.ts';
import { stopWalMaintenance } from '../wal-maintenance.ts';
// Unref maintenance workers must finish before this standalone boot probe exits.
const hold = setInterval(() => {}, 1000);
try {
  database(); closeDatabase();
  assert.equal(await stopWalMaintenance(), true);
} finally { clearInterval(hold); }
