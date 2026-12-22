// Owners: q1025-trustemit owns this table and server/decision/trust-capture.ts trustCaptureNotice; the chip names: shared/folder-trust.ts.
// TRUST-DESIGN-1024 rev3 E2 `notice`, r17/r18 Medium: the booted witness (server/trust-capture-notice.test.ts:121) drives one success chip
// ("folder process choice sent:") and one withheld chip; this table covers every exported folder-trust chip name, so the other two
// success chips ("trusted folder:", "trust chosen:") and every not-trusted chip each have a row. Coverage row, not a fix witness.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FOLDER_TRUST_CHOSEN_PREFIX, FOLDER_TRUST_LATE_PREFIX, FOLDER_TRUST_PASSED_PREFIX, FOLDER_TRUST_PROCESS_NAME, FOLDER_TRUST_STORED_NO_NAME, FOLDER_TRUST_WITHHELD_PREFIX } from '../../shared/folder-trust.ts';

const rows: Array<[chip: string, trusted: boolean]> = [
  [`${FOLDER_TRUST_LATE_PREFIX} AGENTS.md / CLAUDE.md`, true],
  [`${FOLDER_TRUST_CHOSEN_PREFIX} AGENTS.md`, true],
  [`${FOLDER_TRUST_PROCESS_NAME} AGENTS.md`, true],
  [`${FOLDER_TRUST_WITHHELD_PREFIX} AGENTS.md`, false],
  [`${FOLDER_TRUST_PASSED_PREFIX} AGENTS.md`, false],
  [`${FOLDER_TRUST_STORED_NO_NAME} AGENTS.md`, false],
  ['stopped: folder trust', false],
];

it('E2 notice allow-list: trusted only for the three success chips, one line per chip, no chip text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'murage-trust-notice-table-'));
  writeFileSync(join(dir, 'CAPTURE'), '');
  process.env.MURAGE_TRUST_CAPTURE_DIR = dir;
  const { trustCaptureNotice } = await import('./trust-capture.ts');
  rows.forEach(([chip], n) => trustCaptureNotice('thread-notice-table', `turn-${n}`, chip));
  const lines = readdirSync(dir).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
  expect(lines.map(l => [l.turnId, l.trusted, Object.keys(l).sort().join(',')]))
    .toEqual(rows.map(([, trusted], n) => [`turn-${n}`, trusted, 'at,kind,threadId,trusted,turnId']));
});
