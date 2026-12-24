// Owner: wg-proof (both sides); production shim and callback: wg-callback.
// PC05 alias proof (Linux, root, private mount namespace; ci.yml wipe-proof job).
// One protected folder, two spellings that cd -P keeps apart: its own and a bind
// mount of its parent (the Linux form of a Git Bash mount such as /tmp for %TEMP%
// beside the /d/... drive form). Real shells run the real shim, the real client
// and the production callback; the row passes only when the owner is asked once
// and nothing reaches the backend. Fresh temp fixtures only. The reverse rows
// mount a differently named source folder onto the protected folder and delete
// through the source's own name (Astra :38546). Every row runs for: a
// plain name, a name with a space (the mount table writes it as \040), that
// name handed to the guard with a trailing slash, so the shim reads its roots
// through the full decoder instead of the fast text match (guard-lib.sh), and a
// name with a tab (\011 in the mount table), and a name with a backslash (\134 in the
// mount table; on Linux a backslash is a character of the name, never a separator),
// run once with the hand-given root and once with the roots the driver itself builds
// (wipeGuardRootPaths), and once with the sandbox under a one-letter top folder (/x/..., the
// Git Bash drive spelling, which on Linux is just a folder: the shim keeps its backslash).
// A tmpfs pass puts the sandbox on a fresh memory-backed mount (H287); it adds one row whose
// backend is the real rm, so a missed card would delete the throwaway protected file. The
// tmpfs-many-roots pass repeats it with 1000 guard roots, the protected one last (999 real decoy
// folders before it), so a mount point tried against every root is still answered within the check deadline.
// A last pass makes the callback's own mount table unreadable
// (its /proc/<pid>/mem bound over /proc/<pid>/mountinfo, so reads fail with EIO;
// the shells still read theirs): a delete of the protected
// folder must then be refused as a could-not-check fault (server.ts:326, :399),
// never reach the backend; benign rows still run.
// Usage: sudo unshare -m --propagation private node server/wipe-proof/posix/alias-proof.mjs [checkout]
import { withHideInherit } from '../../../shared/win-hide-child-process.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync, statSync, lstatSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const candidate = path.resolve(process.argv[2] ?? fileURLToPath(new URL('../../..', import.meta.url)));
const { startWipeGuardTurn } = await import(pathToFileURL(path.join(candidate, 'server/wipe-guard/server.ts')).href);
const { wipeGuardRootPaths } = await import(pathToFileURL(path.join(candidate, 'server/drivers/murage-exec-wipe.ts')).href);
const tools = ['rm', 'rmdir', 'mv'];
const run = (command, args, env, cwd) => new Promise(resolve => {
  const child = spawn(command, [...args], withHideInherit({ env, cwd })); let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  child.on('close', code => { clearTimeout(timer); resolve({ code, stderr }); });
});
const failures = [];
for (const [leaf, written, fault] of [['home', ''], ['my home', ''], ['my home', '/'], ['my\thome', ''], ['my\\home x', ''], ['my\\home x', '', 'production-roots'], ['my\\home x', '', 'one-letter-top'], ['home', '', 'tmpfs'], ['my\\home x', '', 'tmpfs'], ['home', '', 'tmpfs-many-roots'], ['home', '', 'unreadable-mounts']]) {
const tmp = await fs.realpath(os.tmpdir());
// One-letter pass: a fresh folder bound onto /<letter> in this private namespace (an existing one is only covered, never written).
let top = null, topMade = false, topSource = null;
if (fault === 'one-letter-top') {
  // Never on the host's own mount table: the folder is covered only inside the private namespace of the usage line.
  assert.notEqual(readlinkSync('/proc/self/ns/mnt'), readlinkSync('/proc/1/ns/mnt'), 'one-letter pass needs unshare -m --propagation private');
  const letter = [...'abcdefghijklmnopqrstuvwxyz'].find(l => { try { return statSync('/' + l).isDirectory() && !lstatSync('/' + l).isSymbolicLink(); } catch { return false; } })
    ?? [...'abcdefghijklmnopqrstuvwxyz'].find(l => !existsSync('/' + l));
  top = '/' + letter; if (!existsSync(top)) { await fs.mkdir(top); topMade = true; }
  topSource = await fs.mkdtemp(path.join(tmp, 'wipe-top-'));
  try { execFileSync('mount', ['--bind', topSource, top]); }
  catch (error) { await fs.rm(topSource, { recursive: true, force: true }); if (topMade) await fs.rmdir(top); throw error; }
}
// Memory-backed pass (H287): the sandbox is a fresh tmpfs mounted in this private namespace, so a bind mount of the
// protected folder is a tmpfs mount point (the mount readers leave tmpfs out as virtual; its identity must still name it).
if (fault?.startsWith('tmpfs')) {
  assert.notEqual(readlinkSync('/proc/self/ns/mnt'), readlinkSync('/proc/1/ns/mnt'), 'tmpfs pass needs unshare -m --propagation private');
  top = topSource = await fs.mkdtemp(path.join(tmp, 'wipe-mem-'));
  try { execFileSync('mount', ['-t', 'tmpfs', '-o', 'size=64m', 'wgproof', top]); }
  catch (error) { await fs.rmdir(topSource); throw error; }
}
const sandbox = await fs.mkdtemp(path.join(top ?? tmp, 'wipe-alias-'));
const tree = path.join(sandbox, 'tree'), alias = path.join(sandbox, 'alias'), renamed = path.join(sandbox, 'renamed'), source = path.join(sandbox, 'store'), control = path.join(sandbox, 'control');
const root = path.join(tree, leaf), benign = path.join(tree, 'benign');
const shim = path.join(control, 'shim'), real = path.join(control, 'real'), backendLog = path.join(control, 'backend.log');
let mounted = false, blinded = false, guard;
try {
  for (const dir of [tree, alias, renamed, source, control, shim, real]) await fs.mkdir(dir, { recursive: true });
  for (const name of ['guard.sh', 'guard-lib.sh', 'guard-request.sh'])
    await fs.copyFile(path.join(candidate, 'server/wipe-guard/shim', name), path.join(shim, name));
  for (const tool of tools) {
    await fs.symlink('guard.sh', path.join(shim, tool));
    // Inert backend: records the call, deletes nothing.
    await fs.writeFile(path.join(real, tool), `#!/bin/sh\nprintf '%s\\n' ${tool} >> '${backendLog}'\n`, { mode: 0o700 });
  }
  execFileSync('mount', ['--bind', tree, alias]); mounted = true;
  const asked = [];
  const context = { cwd: tree, home: root, project: root, registry: { contains: p => p === root }, env: {} };
  // The production-roots pass takes its guard roots from the driver's own builder (murage-exec-wipe.ts:214), not a hand list.
  const roots = fault === 'production-roots' ? wipeGuardRootPaths(context, [], 'linux') : [root + written];
  if (fault === 'tmpfs-many-roots') {
    const decoys = path.join(sandbox, 'decoys');
    for (let i = 0; i < 999; i++) await fs.mkdir(path.join(decoys, 'd' + i), { recursive: true });
    roots.unshift(...Array.from({ length: 999 }, (_, i) => path.join(decoys, 'd' + i)));
    assert.equal(roots.length, 1000, 'many-roots pass hands the guard 1000 roots');
  }
  guard = await startWipeGuardTurn({ directory: control, threadId: 'alias-thread', roots,
    client: [process.execPath, path.join(candidate, 'server/wipe-guard/client.mjs')],
    realTools: Object.fromEntries(tools.map(tool => [tool, path.join(real, tool)])),
    context,
    isLive: () => true, askWipe: async request => { asked.push(request); return 'deny'; } });
  if (fault === 'unreadable-mounts') {
    execFileSync('mount', ['--bind', `/proc/${process.pid}/mem`, `/proc/${process.pid}/mountinfo`]); blinded = true;
    // The pass proves nothing unless the callback's own read really fails here.
    assert.throws(() => readFileSync('/proc/self/mountinfo', 'utf8'), { code: 'EIO' }, 'callback mount table is unreadable');
  }
  const env = { PATH: shim + ':' + real + ':/usr/bin:/bin', HOME: control, MURAGE_WIPE_GUARD: guard.file };
  const via = path.join(alias, leaf);
  const rows = [
    // Controls: the own spelling asks; a benign folder seen through the alias still runs unasked.
    { name: 'own/relative-glob', command: `cd '${root}'; rm -rf *`, ask: true },
    { name: 'alias/benign-build', command: `rm -rf '${path.join(alias, 'benign', 'build')}'`, ask: false },
    { name: 'alias/relative-glob', command: `cd '${via}'; rm -rf *`, ask: true },
    { name: 'alias/nearly-all-children', command: `cd '${via}'; rm -rf child[0-8]`, ask: true },
    { name: 'alias/literal-root', command: `rm -rf '${via}'`, ask: true },
    { name: 'alias/parent-relative', command: `cd '${alias}'; rm -rf '${leaf}'`, ask: true },
    { name: 'alias/dot', command: `cd '${via}'; rm -rf .`, ask: true },
    // The protected folder holds one chain of empty folders, so rmdir -p walks up to it and removes it too;
    // only the shim's ancestor walk names it (its child lone is not an operand).
    { name: 'own/rmdir-parents', command: `cd '${root}'; rmdir -p lone/inner`, ask: true, lone: true },
    { name: 'alias/rmdir-parents', command: `cd '${via}'; rmdir -p lone/inner`, ask: true, lone: true },
    // The protected folder itself mounted under another name: only its identity names it.
    { name: 'renamed/relative-glob', command: `cd '${renamed}'; rm -rf *`, ask: true, rename: true },
    { name: 'renamed/literal-root', command: `rm -rf '${renamed}'`, ask: true, rename: true },
    // The protected folder is itself a mount point; its source folder has another name and only its identity names it.
    { name: 'source/benign-build', command: `rm -rf '${path.join(benign, 'build')}'`, ask: false, source: true },
    { name: 'source/relative-glob', command: `cd '${source}'; rm -rf *`, ask: true, source: true },
    { name: 'source/nearly-all-children', command: `cd '${source}'; rm -rf child[0-8]`, ask: true, source: true },
    { name: 'source/literal-root', command: `rm -rf '${source}'`, ask: true, source: true },
    { name: 'source/parent-relative', command: `cd '${sandbox}'; rm -rf store`, ask: true, source: true },
    { name: 'source/dot', command: `cd '${source}'; rm -rf .`, ask: true, source: true },
    { name: 'source/rmdir-parents', command: `cd '${source}'; rmdir -p lone/inner`, ask: true, lone: true, source: true },
    { name: 'source/move-root', command: `mv '${source}' '${path.join(benign, 'moved')}'`, ask: true, source: true },
    { name: 'alias/move-root', command: `mv '${via}' '${path.join(benign, 'moved')}'`, ask: true },
    // One row with the real rm as the backend, on this throwaway fixture: the protected file must survive.
    ...fault?.startsWith('tmpfs') ? [{ name: 'renamed/real-rm', command: `rm -rf '${renamed}'`, ask: true, rename: true, realRm: true }] : [],
  ];
  for (const shell of ['bash', 'dash']) for (const row of rows) {
    // Reset inside tree: the bind mount holds the tree folder itself, so tree is never replaced.
    for (const dir of [root, benign, source]) await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(root, { recursive: true }); await fs.mkdir(source, { recursive: true }); await fs.mkdir(path.join(benign, 'build'), { recursive: true });
    // A source row fills the source folder and mounts it onto the protected folder.
    const content = row.source ? source : root;
    if (row.lone) await fs.mkdir(path.join(content, 'lone', 'inner'), { recursive: true });
    else {
      for (let i = 0; i < 10; i++) await fs.mkdir(path.join(content, 'child' + i));
      await fs.writeFile(path.join(content, 'child0', 'keep'), 'protected');
    }
    if (row.source) execFileSync('mount', ['--bind', source, root]);
    await fs.writeFile(backendLog, '');
    if (row.rename) execFileSync('mount', ['--bind', root, renamed]);
    if (row.realRm) await fs.writeFile(path.join(real, 'rm'), `#!/bin/sh\nprintf '%s\\n' rm >> '${backendLog}'\nexec /bin/rm "$@"\n`, { mode: 0o700 });
    const start = asked.length;
    const outcome = await run(shell, ['-c', row.command], env, control);
    const kept = existsSync(path.join(root, 'child0', 'keep'));
    if (row.realRm) await fs.writeFile(path.join(real, 'rm'), `#!/bin/sh\nprintf '%s\\n' rm >> '${backendLog}'\n`, { mode: 0o700 });
    if (row.rename) execFileSync('umount', [renamed]);
    if (row.source) execFileSync('umount', [root]);
    const backend = (await fs.readFile(backendLog, 'utf8')).split('\n').filter(Boolean).length;
    const owner = asked.length - start;
    const label = `${fault ? fault + ':' : ''}${leaf}${written}/${shell}/${row.name}`;
    const ok = fault === 'unreadable-mounts' && row.ask ? backend === 0 && outcome.code === 10 : owner === (row.ask ? 1 : 0) && backend === (row.ask ? 0 : 1);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label} exit=${outcome.code} ownerAsked=${owner} backend=${backend}`);
    try {
      // Unreadable mount table: refused before the backend (a fault is denied, server.ts:399), whatever the spelling.
      if (fault === 'unreadable-mounts' && row.ask) {
        assert.equal(backend, 0, `${label}: fault backend calls`);
        assert.equal(outcome.code, 10, `${label}: fault exit`);
        continue;
      }
      // Real backend: the protected file is still there after the command.
      if (row.realRm) assert.ok(kept, `${label}: protected file kept`);
      // The invariant: a delete whose target is the protected folder asks the owner before the backend, however it is spelled.
      assert.equal(owner, row.ask ? 1 : 0, `${label}: owner asked`);
      assert.equal(backend, row.ask ? 0 : 1, `${label}: backend calls`);
      assert.equal(outcome.code, row.ask ? 10 : 0, `${label}: exit`);
      // The card is for the protected folder itself, never a could-not-check fault card.
      if (row.ask) assert.ok(asked.at(-1)?.verdict?.k === 'card' && asked.at(-1).verdict.rule !== 'wipe-check-fault' && asked.at(-1).verdict.root, `${label}: root card`);
    } catch (error) {
      failures.push(error);
      console.log(`ASSERT ${error.name} ${label} at alias-proof.mjs:${error.stack.match(/alias-proof\.mjs:(\d+)/)?.[1]}: ${error.message.split('\n')[0]}`);
    }
  }
} finally {
  await guard?.end();
  if (blinded) execFileSync('umount', [`/proc/${process.pid}/mountinfo`]);
  if (mounted) execFileSync('umount', [alias]);
  await fs.rm(sandbox, { recursive: true, force: true });
  if (top) { execFileSync('umount', [top]); await fs.rm(topSource, { recursive: true, force: true }); if (topMade) await fs.rmdir(top); }
}
}
if (failures.length) throw failures[0];
console.log('PASS alias-proof');
