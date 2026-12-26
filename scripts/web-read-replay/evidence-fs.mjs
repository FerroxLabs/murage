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
  // Existing ancestors may be private fixture homes and must stay private.
  // They are named before they are made: Windows returns the first one with
  // its \\?\ prefix, which no parent of `full` ever equals.
  const own = [full];
  for (let at = full; !existsSync(at) && dirname(at) !== at; at = dirname(at)) if (at !== full) own.push(at);
  mkdirSync(full, { recursive: true, mode: 0o755 });
  for (const directory of own) chmodSync(directory, 0o755);
  return full;
}
export function writeEvidence(path, data) {
  const full = safe(path); evidenceDir(dirname(full));
  writeFileSync(full, data); chmodSync(full, 0o644);
}
