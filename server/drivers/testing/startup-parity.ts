import { tmpdir } from "node:os";

// Complete native startup snapshots, with only ephemeral identity values normalized.
// No argv flag or turn/start field is removed from the comparison.
export function normalizeStartup(value: unknown, cwd: string): unknown {
 const text = (s: string) => {
  if (process.platform === "win32") {
   const path = s.replaceAll("\\", "/");
   const folder = cwd.replaceAll("\\", "/"), tmp = tmpdir().replaceAll("\\", "/");
   if (path.toLowerCase() === folder.toLowerCase()) return "<cwd>";
   if (path.toLowerCase().startsWith(`${tmp.toLowerCase()}/`)) s = `/tmp/murage-worker-sample${path.slice(tmp.length)}`;
  }
  return s.split(cwd).join('<cwd>')
  // MAIN RULING INT-CONFLICT-DEFAULT 83a3a611ca / e7f3da9ccf2: normalize the isolated worker's temporary root/home; preserve every argv field.
  // a Mac's isolated worker sits under Apple's temp folder with a short name
  .replace(/(?:\/private)?\/var\/folders\/[^/\s]+\/[^/\s]+\/T\/mw-([A-Za-z0-9]{6})(?=\/)/g, '/tmp/murage-worker-$1')
  .replace(/\/tmp\/murage-worker-[A-Za-z0-9]{6}\/home(?=\/|$)/g, '/tmp/murage-test-home-<temp>')
  .replace(/\/tmp\/murage-worker-[A-Za-z0-9]{6}\//g, '/tmp/')
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
  .replace(/claude-private\/[a-f0-9]+\.json/g, 'claude-private/<settings>.json')
  .replace(/http:\/\/127\.0\.0\.1:\d+/g, 'http://127.0.0.1:<port>')
  .replace(/\/tmp\/[^\s"']+/g, s => s.replace(/-[A-Za-z0-9]{6}(?=\/|$)/g, '-<temp>'));
 };
 if (typeof value === 'string') return text(value);
 if (Array.isArray(value)) return value.map(v => normalizeStartup(v, cwd));
 if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, normalizeStartup(v,cwd)]));
 return value;
}
