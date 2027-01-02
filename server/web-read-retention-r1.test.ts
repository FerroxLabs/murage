import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { windowsDirectoryInheritCheck } from './win-acl.ts';
import { WebDocuments } from './web-documents.ts';
import { WebDocumentBudget } from './web-document-budget.ts';
import { BrowserExtensionExecutor } from './browser-extension-executor.ts';
import { removeTempDirSync } from './testing/cleanup.ts';
it('per-bot and global caps span stores, and disposal immediately returns capacity', () => {
  const budget = new WebDocumentBudget(':memory:', 40, 24);
  const a = new WebDocuments(100, Date.now, 'a', budget), b = new WebDocuments(100, Date.now, 'a', budget), c = new WebDocuments(100, Date.now, 'c', budget);
  try {
    a.save('a/thread1', '12345678', 'https://a.test');
    expect(() => b.save('a/thread2', '12345', 'https://a.test')).toThrow('full');
    c.save('c/thread1', '1234567890', 'https://c.test');
    expect(() => b.save('a/thread2', '123', 'https://a.test')).toThrow('full');
    a.dispose();
    expect(b.save('a/thread2', '12345678', 'https://a.test').text).toBe('12345678');
  } finally { a.dispose(); b.dispose(); c.dispose(); budget.close(); }
});
it('a new store sweeps expired siblings even without timer delivery', () => {
  let now = 0;
  const budget = new WebDocumentBudget(':memory:', 20, 20);
  const a = new WebDocuments(100, () => now, 'a', budget);
  a.save('a/t', '1234567890', 'https://a.test'); now = 3_600_001;
  const b = new WebDocuments(100, () => now, 'b', budget);
  try { expect(b.save('b/t', '1234567890', 'https://b.test').eof).toBe(true); expect((a as any).entries.size).toBe(0); }
  finally { a.dispose(); b.dispose(); budget.close(); }
});
it('independent reader processes share the same aggregate ceiling', () => {
  const root = mkdtempSync(join(tmpdir(), 'web-budget-test-')), file = join(root, 'budget.sqlite');
  const budget = new WebDocumentBudget(file, 20, 20);
  try {
    budget.reserve('parent', 'a', 16);
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `import { WebDocumentBudget } from ${JSON.stringify(new URL('./web-document-budget.ts', import.meta.url).href)}; const b = new WebDocumentBudget(${JSON.stringify(file)},20,20); try { b.reserve('child','b',8); process.exitCode=9; } catch(e) { if (!e.message.includes('full')) throw e; } finally { b.close(); }`], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
  } finally { budget.release('parent'); budget.close(); removeTempDirSync(root); }
});
it('Chrome invalidates only the saved origin and clears on close', async () => {
  const executor = new BrowserExtensionExecutor({ documentOwner: 'fixture-bot', authorize: () => true, access: async () => true, admit: async () => true, transport: {} as any });
  const documents = (executor as any).readDocuments as WebDocuments;
  const a = documents.save('browser', 'A tail', 'https://a.test/page'), b = documents.save('browser', 'B tail', 'https://b.test/page');
  executor.invalidateReadOrigin('https://a.test');
  expect(() => documents.read('browser', { handle: a.handle })).toThrow('missing');
  expect(documents.read('browser', { handle: b.handle }).text).toBe('B tail');
  await executor.close();
  expect(() => documents.read('browser', { handle: b.handle })).toThrow('missing');
});
it('startup sweeps reservations from exited readers', () => {
  const root = mkdtempSync(join(tmpdir(), 'web-budget-startup-')), file = join(root, 'budget.sqlite');
  try {
    const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `import { WebDocumentBudget } from ${JSON.stringify(new URL('./web-document-budget.ts', import.meta.url).href)}; const b = new WebDocumentBudget(${JSON.stringify(file)},20,20); b.reserve('exited','bot',20); b.close();`], { encoding: 'utf8' });
    expect(child.status, child.stderr).toBe(0);
    const budget = new WebDocumentBudget(file, 20, 20);
    try { expect(() => budget.reserve('new', 'bot', 20)).not.toThrow(); }
    finally { budget.release('new'); budget.close(); }
  } finally { removeTempDirSync(root); }
});

// Exercise the Windows choice of budget directory even on Unix, where the normal ledger ignores TMPDIR.
const windowsBudget = `
  import { sharedWebDocumentBudget as open } from ${JSON.stringify(new URL('./web-document-budget.ts', import.meta.url).href)};
  export function sharedWebDocumentBudget() {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try { return open(); } finally { Object.defineProperty(process, 'platform', platform); }
  }
`;
// The time a native permission read takes belongs to the host. These cases read the real permissions without the startup limit,
// and the Windows case below ends the read at that limit.
const securityRunner = (timedOut: boolean) => `
  const { registerHooks: hookSecurityRunner } = await import('node:module');
  hookSecurityRunner({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/server/channels/signal/windows-security-runner.ts')) return loaded;
    const source = String(loaded.source), anchor = 'options=windowsPowerShellOptions(file,options);';
    if (source.split(anchor).length !== 2) throw Error('security runner anchor changed');
    return { ...loaded, source: source.replace(anchor, ${timedOut}
      ? "throw Object.assign(Error('fixture read limit'),{code:'ETIMEDOUT'});"
      : 'options={...windowsPowerShellOptions(file,options),timeout:60_000};') };
  }});
`;
const permissionReadEnds = process.platform === 'win32' ? ['unread fallback'] : [];
it.each(['missing', 'unusable', 'both unavailable', 'shared fallback', ...permissionReadEnds])('server starts with a %s temporary path', async kind => {
  const root = mkdtempSync(join(tmpdir(), 'web-budget-boot-'));
  const parent = join(root, 'parent'), requested = join(parent, 'temp');
  if (kind !== 'missing') writeFileSync(parent, 'keep');
  let server: VerificationServer | undefined;
  try {
    const start = launchVerificationServer(process.env, undefined, { instrumentationSource: `
      ${securityRunner(kind === 'unread fallback')}
      const { mkdirSync, chmodSync } = await import('node:fs');
      const { join } = await import('node:path');
      const data = process.env.MURAGE_DATA_DIR;
      const folders = [data, join(data, 'run'), join(data, 'run', 'tmp')];
      if (${kind === 'unusable' || kind === 'shared fallback' || kind === 'unread fallback'}) {
        mkdirSync(folders[2], {recursive:true, mode:0o700});
        if (process.platform === 'win32') {
          const { windowsAclRestrict } = await import(${JSON.stringify(new URL('./win-acl.ts', import.meta.url).href)});
          for (const folder of folders) if (!windowsAclRestrict(folder)) throw Error('private fixture unavailable');
        }
      }
      if (process.platform !== 'win32') {
        const { registerHooks } = await import('node:module');
        registerHooks({ resolve(name, context, next) {
          if (context.parentURL?.endsWith('/web-documents.ts') && name === './web-document-budget.ts')
            return { shortCircuit: true, url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(windowsBudget))} };
          return next(name, context);
        }});
      }
      if (${kind === 'shared fallback'}) {
        const folder = folders[2];
        if (process.platform === 'win32') {
          const { execFileSync } = await import('node:child_process');
          execFileSync(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [folder, '/grant', '*S-1-1-0:(OI)(CI)RX'], {windowsHide:true});
        } else chmodSync(folder, 0o755);
      }
      if (${kind === 'both unavailable'}) {
        const { writeFileSync } = await import('node:fs');
        const run = join(process.env.MURAGE_DATA_DIR, 'run');
        mkdirSync(run, {recursive:true, mode:0o700});
        writeFileSync(join(run, 'tmp'), 'keep');
      }
      if (process.platform === 'win32' && ${kind === 'unusable' || kind === 'shared fallback'}) {
        // The fixture folders must be readable, so that startup's answer is about their permissions.
        const { realpathSync } = await import('node:fs');
        const { windowsSecurityReadSync } = await import(${JSON.stringify(new URL('./channels/signal/storage.ts', import.meta.url).href)});
        const paths = folders.map(path => realpathSync.native(path));
        if (windowsSecurityReadSync(paths, undefined, process.env, 'paths')?.length !== paths.length) throw Error('private fixture ACL read unavailable');
      }
      process.env.TEMP = process.env.TMP = process.env.TMPDIR = ${JSON.stringify(requested)};
    ` });
    await expect(start).resolves.toBeDefined();
    server = await start;
    expect((await fetch(server.info.url + '/api/health')).ok).toBe(true);
    if (kind !== 'missing') expect(readFileSync(parent, 'utf8')).toBe('keep');
    const fallback = join(server.info.dataDir, 'run', 'tmp');
    if (kind === 'shared fallback' || kind === 'unread fallback') expect(readdirSync(fallback)).toEqual([]);
    const { secret } = await (await fetch(server.info.url + '/api/desktop-secret')).json() as { secret: string };
    const headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret };
    const config = await (await fetch(server.info.url + '/api/config', { headers })).json() as { tempUnavailable?: boolean };
    expect(config.tempUnavailable).toBe(kind === 'shared fallback' || kind === 'unread fallback' || kind === 'both unavailable' ? true : undefined);
    if (kind === 'shared fallback' || kind === 'unread fallback') return;
    if (kind === 'both unavailable') {
      expect(readFileSync(fallback, 'utf8')).toBe('keep');
      return;
    }
    const temp = kind === 'missing' ? requested : fallback;
    const ledger = join(temp, 'murage-web-budget-' + (process.getuid?.() ?? 'user'));
    expect(existsSync(join(ledger, 'reservations.sqlite'))).toBe(true);
    expect(readdirSync(temp).some(name => name.startsWith('murage-pi-roots-'))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(temp).mode & 0o077).toBe(0);
    else if (kind === 'unusable') expect(windowsDirectoryInheritCheck(temp)).toBe('owner-only');
  } finally { await server?.close(); removeTempDirSync(root); }
}, 150_000);
