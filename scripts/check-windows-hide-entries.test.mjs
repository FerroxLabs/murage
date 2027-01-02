import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { it, expect } from 'vitest';
import { checkWindowsHideEntries, firstInstaller, inspectChildEntries } from './check-windows-hide-entries.mjs';
import { spawnNodeFreshRealm } from '../server/testing/win-hide-fresh-realm.mjs';
const prefix = `import {withHideInherit} from '../shared/win-hide-child-process.mjs'; import {Worker} from 'node:worker_threads'; import {fork,spawn,execFile} from 'node:child_process';`;
it('all package roots install first and all overrides inherit',()=>{
 const result=checkWindowsHideEntries(process.cwd());expect(result.entries.length).toBeGreaterThan(35);expect(result.failures).toEqual([]);
},120000);
it('rejects any executable import before the genuine installer',()=>{
 expect(firstInstaller(`import '../shared/win-hide-child-process.mjs';`,'server/x.ts')).toBe(true);
 expect(firstInstaller(`import type {X} from './x.ts'; import '../shared/win-hide-child-process.mjs';`,'server/x.ts')).toBe(true);
 expect(firstInstaller(`run(); import '../shared/win-hide-child-process.mjs';`,'server/x.ts')).toBe(false);
 expect(firstInstaller(`import '../fake/win-hide-child-process.mjs';`,'server/x.ts')).toBe(false);
});
it('never resolves descendants, including CWD paths and assignments after launch',()=>{
 for(const code of [`let target=unknown;new Worker(target);target=SPAWNED_PROXIES.memoryWorker;`,`new Worker('./child.cjs');`,`fork(unknown);`,`new Worker(code,{eval:true});`]) {
  const result=inspectChildEntries('server/x.ts',prefix+code);expect(result.entries).toEqual([]);expect(result.failures).toEqual([]);
 }
});
it('fails closed on literals, spreads and nonliteral options; no assignment tracking',()=>{
 for(const expression of ['{env:{}}','{execArgv:[]}','{...other}','options','makeOptions()']) for(const call of [`new Worker(target,${expression})`,`fork(target,[],${expression})`,`spawn(target,[],${expression})`,`execFile(target,[],${expression})`]) {
  expect(inspectChildEntries('server/x.ts',prefix+call).failures,call).toHaveLength(1);
 }
 for(const call of [`new Worker(target,withHideInherit({execArgv:[]}))`,`spawn(target,[],withHideInherit(options))`,`fork(target,withHideInherit({env:{}}))`]) expect(inspectChildEntries('server/x.ts',prefix+call).failures,call).toEqual([]);
 expect(inspectChildEntries('server/x.ts',prefix+'const options=withHideInherit({env:{}});spawn(target,[],options)').failures).toHaveLength(1);
});
it('a similarly named local function cannot authorize an override',()=>{
 expect(inspectChildEntries('server/x.ts',`import {spawn} from 'node:child_process';function withHideInherit(x){return x;}spawn('node',[],withHideInherit({env:{}}));`).failures).toHaveLength(1);
});

it('cannot erase Worker API discovery with an assignment after the call',()=>{
 for(const code of ["let W=Worker;new W(target,{env:{}});W=unknown;", "let W;W=Worker;new W(target,{env:{}});W=unknown;"])
  expect(inspectChildEntries('server/x.ts',prefix+code).failures.length).toBeGreaterThan(0);
});

it('rejects mutable API aliases rather than selecting a later overload kind',()=>{
 const source="import {spawn,exec} from 'node:child_process';let run=spawn;run('node',[],options);run=exec;";
 expect(inspectChildEntries('server/x.ts',source).failures.length).toBeGreaterThan(0);
});
it('rejects helper shadowing and fake CommonJS helper imports',()=>{
 for(const source of [prefix+"function f(withHideInherit){spawn('node',[],withHideInherit({env:{}}));}","const {spawn}=require('child_process');const {withHideInherit}=require('../fake/win-hide-child-process.mjs');spawn('node',[],withHideInherit({env:{}}));"])
 expect(inspectChildEntries('server/x.ts',source).failures.length).toBeGreaterThan(0);
});
it('rejects ambiguous second-slot overrides even when a third argument is present',()=>{
 for(const name of ['fork','spawn','spawnSync','execFile','execFileSync','exec','execSync']) {
  for(const tail of ['undefined','null','[]','()=>{}','{}','"arg"','42']) {
   const source=`import {${name}} from 'node:child_process';const opts={env:{},execArgv:[]};${name}('./child.cjs',opts,${tail});`;
   expect(inspectChildEntries('server/x.ts',source).failures,source).toHaveLength(1);
  }
 }
});

it('rejects spread launch arguments with unknown options positions',()=>{
 for(const code of ["fork(...args)","fork('./child.cjs',...args)","spawn('node',...args)"])
  expect(inspectChildEntries('server/x.ts',prefix+code).failures,code).toHaveLength(1);
});

// Keep the repaired startup/inheritance boundaries independently measurable
// while the aggregate gate also reports packaging or API-discovery failures.
it('registered production roots install the genuine preload before runtime imports', () => {
  const { entries } = checkWindowsHideEntries(process.cwd());
  for (const file of entries) expect(firstInstaller(readFileSync(file, 'utf8'), file), file).toBe(true);
}, 120000);

it('production launch overrides preserve preload inheritance at the call boundary', () => {
  for (const file of ['server/io-proxy-launcher.ts', 'server/drivers/phone-proxy.ts', 'server/job-launcher.ts', 'server/drivers/cli-mount-relay.ts']) {
    expect(inspectChildEntries(file, readFileSync(file, 'utf8')).failures, file).toEqual([]);
  }
});

it('installs the Windows preload before the backup coordinator initializes its inventory', () => {
  const entry = new URL('../server/backup-coordinator.ts', import.meta.url).href;
  const result = spawnNodeFreshRealm(['--input-type=module', '-e', `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const observed = [];
    const freeze = Object.freeze;
    Object.freeze = value => {
      if (value && Object.hasOwn(value, 'messages.db') && Object.hasOwn(value, 'setup.json')) {
        observed.push(Boolean(process[Symbol.for('murage.windowsHide.installed')]));
      }
      return freeze(value);
    };
    await import(${JSON.stringify(entry)});
    console.log(JSON.stringify(observed));
  `]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([true]);
});

function freshNode(fixture, ...args) {
  const result = spawnNodeFreshRealm([
    '--input-type=module', '-e', `await (${fixture})(specifier => import(specifier), ...${JSON.stringify(args)})`,
  ]);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it('keeps the real relay replacement proof hidden with only its required environment', () => {
  const { preload, accepted, hidden, keys, runAsNode } = freshNode(async (load, entry) => {
    const { spawn } = await load('node:child_process');
    const { once } = await load('node:events');
    const { mkdtempSync, rmSync } = await load('node:fs');
    const { createServer } = await load('node:net');
    const { tmpdir } = await load('node:os');
    const { basename, join } = await load('node:path');
    const { createInterface } = await load('node:readline');
    const dir = mkdtempSync(join(tmpdir(), 'relay-proof-'));
    const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + basename(dir) : join(dir, 'relay.sock');
    const relay = createServer(socket => {
      const lines = createInterface({ input: socket });
      lines.once('line', () => {
        lines.once('line', pid => socket.end(/^\d+$/.test(pid) ? '\nfixture accepted\n' : ''));
        socket.write('a'.repeat(32) + '\n');
      });
    });
    try {
      await once(relay.listen(endpoint), 'listening');
      const child = spawn(process.execPath, ['--input-type=module', '-e', `await (${async (load, shim) => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const cp = process.getBuiltinModule('node:child_process');
        const spawn = cp.spawn;
        cp.spawn = (file, args, options) => {
          const proof = spawn(file, args, options);
          proof.once('spawn', () => process.stderr.write(JSON.stringify({
            hidden: options.windowsHide,
            runAsNode: options.env.ELECTRON_RUN_AS_NODE,
            keys: Object.keys(options.env).filter(key => key !== 'NODE_OPTIONS'),
            preload: options.env.NODE_OPTIONS ?? '',
          })));
          return proof;
        };
        process.getBuiltinModule('node:module').syncBuiltinESMExports();
        process.argv.push('--server', 'fixture');
        await load(shim);
      }})(specifier => import(specifier), ${JSON.stringify(entry)})`], {
        env: {
          SystemRoot: process.env.SystemRoot, MURAGE_RELAY_SOCKET: endpoint, MURAGE_RELAY_TICKET: 'fixture',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '', proof = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { proof += chunk; });
      const [code] = await once(child, 'close');
      if (code !== 0 || !proof) throw new Error(`The relay proof process did not start: ${code} ${proof}`);
      console.log(JSON.stringify({ ...JSON.parse(proof), accepted: stdout.trim() }));
    } finally {
      relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, new URL('../server/drivers/cli-mount-shim.ts', import.meta.url).href);
  expect(accepted).toBe('fixture accepted');
  expect(hidden).toBe(true);
  expect(keys).toEqual(['ELECTRON_RUN_AS_NODE']);
  expect(runAsNode).toBe('1');
  expect(preload).toBe('--require=' + JSON.stringify(fileURLToPath(new URL('../shared/win-hide-child-process.cjs', import.meta.url))));
}, 30_000);

it('carries only the Windows preload into every Worker reviewing a large private runtime', () => {
  const observed = freshNode(async (load, entry, installer) => {
    const fs = process.getBuiltinModule('node:fs');
    const { tmpdir } = await load('node:os');
    const { dirname, join } = await load('node:path');
    const { syncBuiltinESMExports } = await load('node:module');
    const workers = process.getBuiltinModule('node:worker_threads');
    const platform = process.platform;
    const cwd = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'private-reader-')));
    const root = join(cwd, 'python');
    const runner = platform === 'win32' ? 'python\\python.exe' : 'python/bin/python3';
    const starts = [];
    const active = [];
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      await load(installer);
      Object.defineProperty(process, 'platform', { value: platform });
      workers.Worker = new Proxy(workers.Worker, {
        construct(target, args, receiver) {
          const worker = Reflect.construct(target, args, receiver);
          if (args[1]?.workerData === 'private-python') {
            starts.push(args[1].execArgv);
            active.push(worker);
          }
          return worker;
        },
      });
      // Review the real host's paths, then simulate Windows at the Worker boundary.
      const readdir = fs.readdirSync;
      fs.readdirSync = (path, options) => {
        const entries = readdir(path, options);
        if (path === root && options?.withFileTypes) Object.defineProperty(process, 'platform', { value: 'win32' });
        return entries;
      };
      syncBuiltinESMExports();
      const { reviewRoutineScript } = await load(entry);
      const executable = join(cwd, runner);
      fs.mkdirSync(dirname(executable), { recursive: true });
      fs.writeFileSync(executable, 'fixture interpreter', { mode: 0o755 });
      fs.mkdirSync(join(cwd, 'intake'));
      fs.writeFileSync(join(cwd, 'intake', 'desk.py'), 'print(1)\n');
      for (let i = 0; i < 512; i++) fs.writeFileSync(join(root, i + '.py'), 'print(1)\n');
      const reviewed = reviewRoutineScript({ engine: 'local', cwd, command: runner + ' intake/desk.py check' }, cwd, []);
      console.log(JSON.stringify({ approved: Boolean(reviewed?.key), starts }));
    } finally {
      await Promise.all(active.map(worker => worker.terminate()));
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, new URL('../server/routine-script.ts', import.meta.url).href,
  new URL('../shared/win-hide-child-process.mjs', import.meta.url).href);
  expect(observed.approved).toBe(true);
  expect(observed.starts).toHaveLength(8);
  const flag = '--require=' + fileURLToPath(new URL('../shared/win-hide-child-process.cjs', import.meta.url));
  expect(observed.starts).toEqual(Array.from({ length: 8 }, () => [flag]));
}, 30_000);

it('installs the Windows preload before a fresh private reader starts serving its Worker', () => {
  const installed = freshNode(async (load, entry) => {
    const { once } = await load('node:events');
    const { Worker } = await load('node:worker_threads');
    const worker = new Worker(`(${async (load, entry) => {
      const { parentPort } = await load('node:worker_threads');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { registerHooks } = process.getBuiltinModule('node:module');
      const observedCrypto = 'data:text/javascript,' + encodeURIComponent(
        "export * from 'node:crypto'; globalThis.readerStartedGuarded = Boolean(process[Symbol.for('murage.windowsHide.installed')]);",
      );
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === 'node:crypto' && context.parentURL === entry) return { url: observedCrypto, shortCircuit: true };
          return next(specifier, context);
        },
      });
      const on = parentPort.on;
      parentPort.on = function (event, listener) {
        if (event === 'message') this.postMessage([globalThis.readerStartedGuarded, Boolean(process[Symbol.for('murage.windowsHide.installed')])]);
        return on.call(this, event, listener);
      };
      await load(entry);
    }})(specifier => import(specifier), ${JSON.stringify(entry)})`, { eval: true, execArgv: [], workerData: 'private-python' });
    try {
      const [ready] = await once(worker, 'message');
      console.log(JSON.stringify(ready));
    } finally {
      await worker.terminate();
    }
  }, new URL('../server/private-python-reader.ts', import.meta.url).href);
  expect(installed).toEqual([true, true]);
}, 30_000);
