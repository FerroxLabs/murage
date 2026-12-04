import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExternalEvidencePath } from './evidence-path.mjs';
import { safeWipeSync } from '../server/testing/safe-wipe.mjs';

// The inputs ship in the tree (evidence-test-inputs.json: archive path -> text,
// base64 for .gz), so the public snapshot carries everything its tests read and
// no runner fetches a commit (the workflows' --allow-fetch has nothing left to
// fetch). Tests read them outside the checkout.
export function prepareEvidenceTestInputs() {
  const inputs = JSON.parse(readFileSync(new URL('evidence-test-inputs.json', import.meta.url), 'utf8'));
  const destination = mkdtempSync(join(assertExternalEvidencePath(tmpdir()), 'murage-evidence-inputs-'));
  try {
    for (const [path, content] of Object.entries(inputs)) {
      if (path.startsWith('/') || path.split('/').includes('..')) throw Error(`Invalid evidence input path ${path}`);
      mkdirSync(dirname(join(destination, path)), { recursive: true });
      writeFileSync(join(destination, path), path.endsWith('.gz') ? Buffer.from(content, 'base64') : content);
    }
    return destination;
  } catch (error) {
    safeWipeSync(destination, { reason: 'incomplete qualification test inputs' });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(prepareEvidenceTestInputs());
}
