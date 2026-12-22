// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from 'vitest';
import { autoVerdict } from './auto-approve.ts';
import { r2Rows, physicalFullAccessRows } from './testing/no-limits-r2-cases.ts';
import { segmentDesignRows } from './testing/no-limits-segment-design-cases.ts';
import { y3bRows } from './testing/no-limits-y3b-cases.ts';
import baseline from './testing/int19m11-full-access.fixture.json' with { type: 'json' };
// MAIN RULING 2026-11-13 MM-1: fixture regenerated for approved reason metadata
// Regenerate through scripts/update-int19m11-full-access-fixture.mjs.
// Keep every serialized verdict field, including omission and insertion order.
// green4 r3/r4 (2026-12-16): rows re-pinned to the production writer where a ruling covers the change: unreadable non-wipe
// commands run at Full access and the key guard stays (n4:6903 (1)(2), correction n4:6987; 97684216ef). r4: the last 74 rows
// (46 AR-* protected-path, 26 system-folder, P-c-RED, read-17) re-pinned per MAIN-RULING n4:32696 (bar = 1.0.25 at the same
// level): released 1.0.25 685e4130ed gives the same bytes for all 319 rows, so the 74 run in 1.0.25 too. P-c-RED and read-17 run
// in real bash 5.2 and zsh 5.9 with a fake home: syntax error / command not found, nothing touched.
it('M1 Full access verdict bytes equal integration start for all G-NL inputs', () => {
  const rows=[...r2Rows,...physicalFullAccessRows,...segmentDesignRows.map(row=>({...row,cwd:'/work'})),...y3bRows];
  const actual=rows.map((row,index)=>({index,id:row.id,verdict:autoVerdict({autoApprove:true,fullAccess:true,noLimits:false},'tool' in row ? row.tool??'Bash' : 'Bash',row.command,{ownerStarted:true,fullAccessOrigin:'owner',outsideRead:null,commandText:row.command,commandCwd:row.cwd,workFolder:row.cwd,unseen:{platform:'posix'},promptFacts:{cwd:row.cwd,home:'/home/fixture'}})}));
  expect(actual).toHaveLength(319);
  const reasons = actual.map(row => row.verdict.reason ?? '<absent>');
  expect(Object.fromEntries([...new Set(reasons)].sort().map(reason => [reason, reasons.filter(value => value === reason).length]))).toEqual({
    '<absent>': 316, tokenizer: 3,
  });
  expect(JSON.stringify(actual)).toBe(JSON.stringify(baseline));
},180000);
