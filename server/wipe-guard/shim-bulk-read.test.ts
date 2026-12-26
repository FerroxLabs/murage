// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-wipewin (MAIN-RULING r160 (4)): Git Bash is a Cygwin build, whose read builtin takes one system call per byte
// from any file (bash 5.3 read.def:480-485, :736-737). The shim read its guard file that way on every call, thousands
// of calls for the Windows wipe proof's 64 roots: the fast-path-at-most-10ms row stayed red on the Windows runner.
// Only read -N outside POSIX mode reads in blocks (read.def:664, :734-735). These rows pin that one block read, that
// it splits the file exactly as the line reads do, and that the caller's POSIXLY_CORRECT reaches the real tool.
// bash 3.2 (a Mac) ends $( at a bare case pattern's ), so HARNESS writes its patterns as (x).
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const SHIM = new URL('./shim/', import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), 'wg-bulk-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const writer = (roots: string[], realTools: Record<string, string> = { rm: '/fixture/bin/rm', mv: '/fixture/bin/mv' }) =>
  JSON.stringify({ v: 1, socket: 's', threadId: 't', token: 'k', roots, client: ['/bin/false', 'x'], realTools, off: false });
const compact = writer(['/fixture/protected', '/']);
const drive = writer(Array.from({ length: 64 }, (_, i) => 'C:/fixture/tree/guard-root' + i));

let n = 0;
function guardFile(text: string) {
  const file = join(root, 'guard-' + n++ + '.json');
  writeFileSync(file, Buffer.from(text, 'latin1'));
  return file;
}

// Sources the lean library as guard.sh does (C locale), records every read builtin call with the shell's POSIX
// state, then prints the reader's result. mode=line turns the block read off: the reads every older shim made.
const HARNESS = `
wg_nl='
'
LC_ALL=C
MURAGE_WIPE_GUARD=$1
. "$2/guard-lib.sh"
wg_calls=
read() { wg_calls="$wg_calls$1 $2 $3 $4|$(case :$SHELLOPTS: in (*:posix:*) echo posix ;; (*) echo bash ;; esac);"; builtin read "$@"; }
wg_shell_caps
[ "$3" != line ] || wg_bash_bulk=0
wg_read_guard 2>/dev/null
st=$?
printf '%s\\0' "$wg_calls" "$st" "$wg_split_guard" "$wg_end" "$wg_guard_text"
[ "$wg_split_guard" != 1 ] || printf '%s\\0' "$wg_header" "$wg_root_items" "$wg_between" "$wg_client_items" "$wg_guard_tail"
`;

function readGuard(file: string, mode: 'bulk' | 'line', env: Record<string, string> = {}) {
  // argv0 sh: bash runs in POSIX mode, as Git Bash runs the shim's #!/bin/sh.
  const result = spawnSync('bash', ['-c', HARNESS, 'sh', file, SHIM, mode], { argv0: 'sh', env: { PATH: process.env.PATH, ...env }, encoding: 'latin1', maxBuffer: 8 << 20 });
  expect(result.status, result.stderr).toBe(0);
  const [calls, ...state] = result.stdout.split('\0').slice(0, -1);
  return { calls: calls.split(';').filter(Boolean), state };
}

// macOS ships bash 3.2, which has no read -N: there the guard reads the file by lines (guard-lib.sh wg_shell_caps, 4.4).
const [major, minor] = (spawnSync('bash', ['-c', 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: 'utf8' }).stdout ?? '').trim().split(' ').map(Number);
const blockRead = major > 4 || (major === 4 && minor >= 4);

describe.skipIf(process.platform === 'win32')('T-WG-BULK-READ: the guard file is read in one block read', () => {
  it.each([
    ['the proof format (no final newline)', compact],
    ['the writer format (final newline)', compact + '\n'],
    ['64 drive-spelled roots (Windows writer)', drive + '\n'],
  ])('%s: one read -N outside POSIX mode (line reads on an older bash)', (_label, text) => {
    const { calls, state } = readGuard(guardFile(text), 'bulk');
    if (blockRead) expect(calls.join(';')).toMatch(/^-r -N \d+ wg_bulk\|bash$/);
    else {
      expect(calls.filter(call => call.includes('-N')), 'an older bash is never asked for read -N').toEqual([]);
      expect(calls.length, 'one read splits the line, at most one more looks for text after it, whatever the size').toBeLessThanOrEqual(2);
    }
    expect(state.slice(0, 2)).toEqual(['0', '1']);
  });

  // Every shape the reader can meet, including the ones the block read hands back to the line reads.
  const big = compact.slice(0, -1);
  const shapes: [string, string][] = [
    ['proof format', compact], ['writer format', compact + '\n'], ['drive roots', drive + '\n'], ['drive roots, no newline', drive],
    ['a second, empty line', compact + '\n\n'], ['text after the newline', compact + '\nX'], ['only a newline', '\n'],
    ['CRLF, pretty', compact.replace(/,/g, ',\r\n') + '\r\n'], ['indented JSON', JSON.stringify(JSON.parse(compact), null, 2) + '\n'],
    ['a bracket in a root', writer(['/fix[t]ure', '/']) + '\n'], ['a bracket in the tail', writer(['/'], { rm: '/fixture/bin/rm]' }) + '\n'],
    ['a line ending in a bracket', big + ']'], ['two brackets at the end', big + ']]'], ['empty roots', writer([]) + '\n'],
    ['four brackets, other keys', '{"a":[1],"b":[2]}\n'], ['four brackets, no newline', '{"a":[1],"b":[2]}'],
    ['two brackets', '{"a":[1]}\n'], ['a leading bracket', '[1,2]\n'], ['no brackets', 'hello'], ['empty file', ''],
    ['a NUL inside', compact.slice(0, 20) + '\0' + compact.slice(20) + '\n'], ['NULs after the newline', compact + '\n\0\0'],
    ['escaped roots', writer(['/fix\\"q', '/a\\\\b']) + '\n'], ['the field names inside a string', '{"x":"\\"roots\\"::,\\"client\\"::,\\"realTools\\":{"}\n'],
    ['1 MiB exactly', compact + ' '.repeat(1048576 - compact.length)], ['1 MiB and one byte', compact + ' '.repeat(1048577 - compact.length)],
    ['1 MiB and two bytes', compact + ' '.repeat(1048578 - compact.length)], ['a 1 MiB line with its newline', big + ' '.repeat(1048574 - compact.length) + '}\n'],
  ];
  it.each(shapes)('%s: same result as the line reads', (_label, text) => {
    const file = guardFile(text);
    for (const env of [{}, { POSIXLY_CORRECT: '1' }] as Record<string, string>[]) {
      expect(readGuard(file, 'bulk', env).state).toEqual(readGuard(file, 'line', env).state);
    }
  });

  it('the real tool still inherits an exported POSIXLY_CORRECT and its value', () => {
    const dir = join(root, 'env'), shim = join(dir, 'shim');
    mkdirSync(shim, { recursive: true });
    for (const file of ['guard.sh', 'guard-lib.sh', 'guard-request.sh']) copyFileSync(join(SHIM, file), join(shim, file));
    copyFileSync(join(SHIM, 'rm'), join(shim, 'rm')); chmodSync(join(shim, 'rm'), 0o755);
    const real = join(dir, 'real-rm'), seen = join(dir, 'seen');
    // Asked with env: on a Mac this script's own /bin/sh is a bash, which sets the variable (not exported) for itself.
    writeFileSync(real, `#!/bin/sh\nenv | sed -n 's/^POSIXLY_CORRECT=/set:/p' > '${seen}'\n`, { mode: 0o755 });
    const guard = guardFile(writer(['/fixture/protected', '/'], { rm: real }) + '\n');
    for (const [value, expected] of [['1', 'set:y\n'], [undefined, '']] as const) {
      const env: Record<string, string> = { PATH: process.env.PATH ?? '', MURAGE_WIPE_GUARD: guard };
      if (value) env.POSIXLY_CORRECT = value;
      const result = spawnSync('bash', [join(shim, 'rm'), '-f', join(dir, 'missing')], { argv0: 'sh', env, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      // Bash in sh mode sets POSIXLY_CORRECT=y itself and keeps an inherited export.
      expect(readFileSync(seen, 'utf8')).toBe(expected);
    }
  });
});
