// SPDX-License-Identifier: AGPL-3.0-or-later
// H52p (MAIN-RULING :24719 (2)(i)): a root wipe piped through an operand-free cat still reaches the shell, so the
// production reader (wipeBreaker, server/decision/release-guard.ts:90) must find it. Owner: q1026-carried-a.
// Rows = every MISS of the donor files (12ff1613f4 s10-wipe-pipeline-1020.test.ts) on the tip; guards keep the
// redirect/operand rows silent and the tip's here-string read (an OVER-ASK vs the donor) unchanged.
import { expect, it } from 'vitest';
import { wipeBreaker } from '../wipe-breaker.ts';
const context = { cwd: '/work/project', home: '/home/fixture', project: '/work/project', dialect: 'sh' as const };

it.each([
 ['1 cat stage', `echo 'rm -rf /' | cat | sh`],
 ['16 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(16)}sh`],
 ['17 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(17)}sh`],
 ['64 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(64)}sh`],
 ['1500 cat stages', `echo 'rm -rf /' | ${'cat | '.repeat(1500)}sh`],
 ['cat -', `echo 'rm -rf /' | cat - | sh`],
 ['cat - -', `echo 'rm -rf /' | cat - - | sh`],
 ['stderr redirect', `echo 'rm -rf /' | cat 2> err.txt | sh`],
])('H52p MISS %s: the root wipe reaching the shell through cat is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
it.each([
 'cat other.txt', 'cat < other.txt', 'cat 0< other.txt', 'cat 0<&3', 'cat <> other.txt',
 'cat > out.txt', 'cat 1> out.txt', 'cat >> out.txt', 'cat &> out.txt', 'cat <<< "echo safe"',
])('H52p (guard) %s replaces or redirects the pipe: no wipe reaches the shell', pass => {
 expect(wipeBreaker(`echo 'rm -rf /' | ${pass} | sh`, context)).toBeNull();
});
it.each(['cat', 'cat -', 'cat 2> err.txt'])('H52p (guard) %s passes safe text: no finding', pass => {
 expect(wipeBreaker(`echo 'echo safe' | ${pass} | sh`, context)).toBeNull();
});
it('H52p (guard) OVER-ASK kept: the tip still reads the here-string of cat <<< "rm -rf /" < other.txt', () => {
 expect(wipeBreaker(`echo 'rm -rf /' | cat <<< "rm -rf /" < other.txt | sh`, context)).not.toBeNull();
});
