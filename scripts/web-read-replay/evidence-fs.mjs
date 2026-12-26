import { existsSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
function safe(path) {
  const full = resolve(path);
  if (full === '/dev' || full.startsWith('/dev/')) throw Error('Evidence must be outside /dev');
  return full;
}
export function evidenceDir(path) {
  const full = safe(path);
  // Only directories made by this call, plus its explicit destination.
  // Existing ancestors may be private fixture homes and must stay private,
  // also one that another process makes meanwhile: each is made on its own.
  const missing = [];
  for (let at = full; !existsSync(at) && dirname(at) !== at; at = dirname(at)) missing.unshift(at);
  for (const directory of missing) {
    try { mkdirSync(directory, { mode: 0o755 }); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    chmodSync(directory, 0o755);
  }
  mkdirSync(full, { recursive: true });
  chmodSync(full, 0o755);
  return full;
}
export function writeEvidence(path, data) {
  const full = safe(path); evidenceDir(dirname(full));
  writeFileSync(full, data); chmodSync(full, 0o644);
}
