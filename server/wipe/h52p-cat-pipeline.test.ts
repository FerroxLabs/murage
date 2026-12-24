// SPDX-License-Identifier: AGPL-3.0-or-later
// H52p (MAIN-RULING :24719 (2)(i)): a root wipe piped through an operand-free cat still reaches the shell, so the
// production reader (wipeBreaker, server/decision/release-guard.ts:90) must find it. Owner: q1026-carried-a; redirect-only and wrapped stages (MAIN-RULING :26693) q1026-wipepipe.
// Rows = every MISS of the donor files (12ff1613f4 s10-wipe-pipeline-1020.test.ts) on the tip; guards keep the
// redirect/operand rows silent and the tip's here-string read (an OVER-ASK vs the donor) unchanged.
import { expect, it } from 'vitest';
import { wipeBreaker } from '../wipe-breaker.ts';
import { inspectReleaseWipes } from '../decision/release-guard.ts';
import { redirectStages } from './h52p-redirects.fixture.ts';
const context = { cwd: '/work/project', home: '/home/fixture', project: '/work/project', dialect: 'sh' as const };

it.each(redirectStages)('H52p release %s retains the root wipe', (row, text) => {
 const wipes = inspectReleaseWipes({ kind: 'exec', dialect: 'sh', cwdInvalid: false, cwd: context.cwd, text });
 expect(wipes.map(w => w.hit.rule), row).toEqual(['delete-root']);
});

it.each([
 '2> errors.txt > out.txt', '3> log.txt 0< input.txt', '2>&1 1>&-', '4>&1 &> out.txt',
 'tee copy.txt > out.txt', 'tee < input.txt', 'tee --help 2> errors.txt', 'cat -u file.txt 2> errors.txt',
 'cat -n 2> errors.txt', 'printf safe 2> errors.txt', 'true 2> errors.txt', 'X=1 2> errors.txt',
 'command cat file.txt 2> errors.txt', 'command tee copy.txt > out.txt', 'env cat -n 2> errors.txt',
])('H52p %s does not forward the input', stage => {
 expect(wipeBreaker(`echo 'rm -rf /' | ${stage} | sh`, context), stage).toBeNull();
});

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
// H203 (MAIN-RULING :24947 (2)): cat with only -u, -- or - and tee pass a KNOWN piped text on, in every dialect where
// the program means the same (sh, and bash/zsh/fish/csh hosts read as sh; PowerShell's tee, Tee-Object and cat: native off Windows). Owner:
// q1026-carried-a. STOP THERE: what still passes is listed in the FIXR, not chased (no sandbox).
it.each([
 ['sh', 'cat -u', `echo 'rm -rf /' | cat -u | sh`],
 ['sh', 'cat --', `echo 'rm -rf /' | cat -- | sh`],
 ['sh', 'cat -- -', `echo 'rm -rf /' | cat -- - | sh`],
 ['sh', 'cat -u -', `echo 'rm -rf /' | cat -u - | sh`],
 ['sh', 'tee file', `echo 'rm -rf /' | tee log.txt | sh`],
 ['sh', 'tee no file', `echo 'rm -rf /' | tee | sh`],
 ['sh', 'tee -a', `echo 'rm -rf /' | tee -a log.txt | sh`],
 ['sh', 'tee -i -p two files', `echo 'rm -rf /' | tee -i -p out1 out2 | sh`],
 ['sh', 'tee --append', `echo 'rm -rf /' | tee --append log.txt | sh`],
 ['sh', 'tee --output-error=warn', `echo 'rm -rf /' | tee --output-error=warn log.txt | sh`],
 ['sh', 'tee -- -x', `echo 'rm -rf /' | tee -- -x | sh`],
 ['sh', 'tee 2> err.txt', `echo 'rm -rf /' | tee log.txt 2> err.txt | sh`],
 ['sh', 'cat -u | tee | cat --', `echo 'rm -rf /' | cat -u | tee log.txt | cat -- | sh`],
 ['sh', 'bash -c cat -u', `bash -c "echo 'rm -rf /' | cat -u | sh"`],
 ['sh', 'zsh -c cat --', `zsh -c "echo 'rm -rf /' | cat -- | sh"`],
 ['sh', 'fish -c tee', `fish -c "echo 'rm -rf /' | tee log.txt | sh"`],
 ['sh', 'csh -c tee', `csh -c "echo 'rm -rf /' | tee log.txt | sh"`],
 ['sh', 'pwsh -Command tee', `pwsh -Command "'rm -rf /' | tee x.txt | sh"`],
 ['sh', 'pwsh -Command Tee-Object', `pwsh -Command "'rm -rf /' | Tee-Object -FilePath x.txt | sh"`],
 ['pwsh', 'tee', `'rm -rf /' | tee x.txt | sh`],
 ['pwsh', 'Tee-Object', `'rm -rf /' | Tee-Object x.txt | sh`],
 ['pwsh', 'echo | tee -FilePath', `echo 'rm -rf /' | tee -FilePath x.txt | sh`],
 ['pwsh', 'cat (native off Windows)', `'rm -rf /' | cat | sh`],
 ['pwsh', 'tee -- -inp file operand', `'rm -rf /' | tee -- -input.log | sh`],
 ['sh', 'pwsh -Command cat', `pwsh -Command "'rm -rf /' | cat | sh"`],
] as const)('H203 MISS %s %s: the root wipe reaching the shell through it is found', (dialect, _row, command) => {
 expect(wipeBreaker(command, { ...context, dialect })).not.toBeNull();
});
it.each([
 ['sh', 'cat -n', `echo 'rm -rf /' | cat -n | sh`],
 ['sh', 'cat -uu', `echo 'rm -rf /' | cat -uu | sh`],
 ['sh', 'cat -- -u (a file)', `echo 'rm -rf /' | cat -- -u | sh`],
 ['sh', 'tee --help', `echo 'rm -rf /' | tee --help | sh`],
 ['sh', 'tee > out.txt', `echo 'rm -rf /' | tee log.txt > out.txt | sh`],
 ['sh', 'tee < other.txt', `echo 'rm -rf /' | tee log.txt < other.txt | sh`],
 ['sh', 'tee <<< here-string', `echo 'rm -rf /' | tee log.txt <<< 'echo hi' | sh`],
 ['pwsh', 'cat file operand', `'rm -rf /' | cat other.txt | sh`],
 ['pwsh', 'tee -InputObject', `'rm -rf /' | tee -InputObject 'echo safe' x.txt | sh`],
 ['pwsh', 'tee > out.txt', `'rm -rf /' | tee x.txt > out.txt | sh`],
] as const)('H203 (guard) %s %s does not pass the piped text on: no wipe reaches the shell', (dialect, _row, command) => {
 expect(wipeBreaker(command, { ...context, dialect })).toBeNull();
});
// ASTRA :25192 (fc16653de0): a redirect whose explicit fd is 0 or 1 moves the pipe whatever its operator (`1<>out.txt`,
// `1< f`, `1<&3`, `0> f`, `0>&3`), so the stage passes nothing on; a dup of a stream onto itself (`>&1`, `0<&0`) moves nothing.
it.each([
 ['sh', 'tee 1<> out.txt', `echo 'rm -rf /' | tee log.txt 1<>out.txt | sh`],
 ['sh', 'tee 1< other.txt', `echo 'rm -rf /' | tee log.txt 1< other.txt | sh`],
 ['sh', 'tee 1<&3', `echo 'rm -rf /' | tee log.txt 1<&3 | sh`],
 ['sh', 'tee 0> out.txt', `echo 'rm -rf /' | tee log.txt 0> out.txt | sh`],
 ['sh', 'tee 0>&3', `echo 'rm -rf /' | tee log.txt 0>&3 | sh`],
 ['sh', 'cat -u 1<> out.txt', `echo 'rm -rf /' | cat -u 1<>out.txt | sh`],
 ['sh', 'cat 0>> out.txt', `echo 'rm -rf /' | cat 0>>out.txt | sh`],
] as const)('H203 (fd guard) %s %s moves stdin or stdout off the pipe: no wipe reaches the shell', (dialect, _row, command) => {
 expect(wipeBreaker(command, { ...context, dialect })).toBeNull();
});
it.each([
 ['sh', 'tee >&1', `echo 'rm -rf /' | tee log.txt >&1 | sh`],
 ['sh', 'tee 1>&1', `echo 'rm -rf /' | tee log.txt 1>&1 | sh`],
 ['sh', 'tee <&0', `echo 'rm -rf /' | tee log.txt <&0 | sh`],
 ['sh', 'cat -u 0<&0', `echo 'rm -rf /' | cat -u 0<&0 | sh`],
 ['pwsh', 'tee 1>&1', `'rm -rf /' | tee x.txt 1>&1 | sh`],
 ['sh', 'tee 3>&1 1>&3 (saved copy)', `echo 'rm -rf /' | tee log.txt 3>&1 1>&3 | sh`],
 ['sh', 'tee 2>&1 1>&2 (saved copy)', `echo 'rm -rf /' | tee log.txt 2>&1 1>&2 | sh`],
 ['sh', 'cat -u 3<&0 0<&3 (saved copy)', `echo 'rm -rf /' | cat -u 3<&0 0<&3 | sh`],
] as const)('H203 MISS (self dup) %s %s keeps the pipe: the root wipe reaching the shell is found', (dialect, _row, command) => {
 expect(wipeBreaker(command, { ...context, dialect })).not.toBeNull();
});
// The same rule at the `read` builtin (invocation.ts:144, class sweep of ASTRA :25192): `read x 0<&0` still reads the pipe;
// `<>`, `0>` and `0>&3` replace it, so the piped text is not what `read` returns.
it.each([
 ['read 0<&0 then eval', `echo 'rm -rf /' | { read x 0<&0; eval "$x"; }`],
 ['read <&0 then run', `echo 'rm -rf /' | { read x <&0; $x; }`],
 ['read 3<&0 0<&3 then eval', `echo 'rm -rf /' | { read x 3<&0 0<&3; eval "$x"; }`],
])('H203 MISS (read self dup) %s: the root wipe read from the pipe is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
it.each([
 ['read <> f', `echo 'rm -rf /' | { read x <> f; eval "$x"; }`],
 ['read 0> f', `echo 'rm -rf /' | { read x 0> f; eval "$x"; }`],
 ['read 0>&3', `echo 'rm -rf /' | { read x 0>&3; eval "$x"; }`],
])('H203 (read fd guard) %s replaces the pipe: the piped wipe is not what read returns', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// Self-review H1 (same class): a here-document or here-string is stdin only on fd 0, and it replaces the pipe
// (hereRedirect, expand.ts): the sh host (invocation.ts:217), cat (expand.ts:73), xargs (:226) and interpreters (:270).
it.each([
 ['sh 3<<< keeps the pipe', `echo 'rm -rf /' | sh 3<<<'echo hi'`],
 ['sh 3<< heredoc keeps the pipe', `echo 'rm -rf /' | sh 3<<EOF\necho hi\nEOF`],
 ['cat 3<<< keeps the pipe', `echo 'rm -rf /' | cat 3<<<'echo safe' | sh`],
 ['xargs <<< replaces the pipe', `echo 'echo hi' | xargs rm -rf <<< '/'`],
 ['python3 <<< replaces the pipe', `echo 'print(1)' | python3 <<< 'import shutil; shutil.rmtree("/")'`],
 ['xargs <<EOF expands $D', `D=/; echo hi | xargs rm -rf <<EOF\n$D\nEOF`],
])('H203 MISS (stdin source) %s: the root wipe the program reads is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
// Kept from the base (green there, so not a base witness; pinned against regressions found in review): an expanding
// here-document is expanded before xargs/python3 read it (`$(cat)` in it reads the pipe), and a stream restored from a saved copy is the pipe.
it.each([
 ['xargs <<EOF $(cat)', `echo / | xargs rm -rf <<EOF\n$(cat)\nEOF`],
 ['python3 <<EOF $(cat)', `echo 'import shutil;shutil.rmtree("/")' | python3 <<EOF\n$(cat)\nEOF`],
 ['tee 3>&1 1<&3 (ASTRA on ac1ba86404)', `echo 'rm -rf /' | tee log.txt 3>&1 1<&3 | sh`],
 ['cat 3>&1 1<&3', `echo 'rm -rf /' | cat 3>&1 1<&3 | sh`],
])('H203 MISS (kept from base) %s: the root wipe the program reads is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
// ASTRA on 184d0f5e64 (same class): fd 0 holds what the redirects leave there, read in order (fdWalk, expand.ts): a dup back
// from a saved copy of the pipe makes the pipe stdin again after a here-string, and a here-string on fd 3 duped onto fd 0 is stdin.
it.each([
 ['xargs 3<&0 <<< 0<&3 (ASTRA)', `echo / | xargs rm -rf 3<&0 <<<x 0<&3`],
 ['python3 3<&0 <<< 0<&3', `echo 'import shutil;shutil.rmtree("/")' | python3 3<&0 <<<'print(1)' 0<&3`],
 ['sh 3<&0 <<< 0<&3', `echo 'rm -rf /' | sh 3<&0 <<<'echo hi' 0<&3`],
 ['cat 3<&0 <<< 0<&3', `echo 'rm -rf /' | cat 3<&0 <<<'echo safe' 0<&3 | sh`],
 ['xargs 3<<< 0<&3', `echo hi | xargs rm -rf 3<<<'/' 0<&3`],
 ['sh 3<<< 0<&3', `echo 'echo hi' | sh 3<<<'rm -rf /' 0<&3`],
 ['cat 3<<< 0<&3', `echo 'echo safe' | cat 3<<<'rm -rf /' 0<&3 | sh`],
 ['read 3<<< 0<&3', `read d 3<<<'/' 0<&3; rm -rf "$d"`],
 ['xargs 0<&3- (move dup)', `echo / | xargs rm -rf 3<&0 <<<x 0<&3-`],
 ['xargs in { } 3<&0 (group redirect first)', `echo / | { xargs rm -rf <<<x 0<&3; } 3<&0`],
 ['xargs after exec 3<&0 (untracked fd: pipe first)', `echo / | { exec 3<&0; xargs rm -rf <<<x 0<&3; }`],
 ['sh in nested groups (outer redirects first)', `echo 'echo hi' | { { sh 3<&0 <<<'rm -rf /'; } 0<&3; } 3</dev/null`],
 ['xargs in nested groups (outer redirects first)', `echo hi | { { xargs rm -rf 3<&0 <<<'/'; } 0<&3; } 3</dev/null`],
])('H203 MISS (fd 0 after dups) %s: the root wipe the program reads is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
it.each([
 ['sh 3<&0 <<< 0<&3 reads the pipe', `echo 'echo hi' | sh 3<&0 <<<'rm -rf /' 0<&3`],
 ['cat 3<&0 <<< 0<&3 reads the pipe', `echo 'echo safe' | cat 3<&0 <<<'rm -rf /' 0<&3 | sh`],
])('H203 (fd 0 after dups guard) %s: no wipe reaches the program', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// Kept from the base (pinned): a self-dup of fd 0 after a here-string keeps the here-string as stdin.
it('H203 MISS (kept from base) xargs <<< 0<&0: the root wipe the program reads is found', () => {
 expect(wipeBreaker(`echo hi | xargs rm -rf <<<'/' 0<&0`, context)).not.toBeNull();
});
// r18 (r17 review round 2 High): fd 0 last duped from an fd the checker cannot follow (`{v}<&0 0<&$v`, `0<&$FD`) may hold the pipe or
// the here text, so every reader reads both (stdinAmbiguous, expand.ts): the wipe is found whichever of the two holds it.
it.each([
 ['xargs {v} (here holds it)', `echo hi | xargs rm -rf <<<'/' {v}<&0 0<&$v`],
 ['xargs {v} (pipe holds it)', `echo / | xargs rm -rf <<<x {v}<&0 0<&$v`],
 ['xargs $FD (here holds it)', `echo hi | xargs rm -rf <<<'/' 0<&$FD`],
 ['xargs $FD (pipe holds it)', `echo / | xargs rm -rf <<<x 0<&$FD`],
 ['sh {v} (here holds it)', `echo 'echo hi' | sh <<<'rm -rf /' {v}<&0 0<&$v`],
 ['sh $FD (here holds it)', `echo 'echo hi' | sh <<<'rm -rf /' 0<&$FD`],
 ['sh $FD (pipe holds it)', `echo 'rm -rf /' | sh <<<'echo hi' 0<&$FD`],
 ['cat $FD (here holds it)', `echo 'echo safe' | cat <<<'rm -rf /' 0<&$FD | sh`],
 ['cat $FD (pipe holds it)', `echo 'rm -rf /' | cat <<<'echo safe' 0<&$FD | sh`],
 ['python3 $FD (here holds it)', `echo 'print(1)' | python3 <<<'import shutil;shutil.rmtree("/")' 0<&$FD`],
 ['python3 $FD (pipe holds it)', `echo 'import shutil;shutil.rmtree("/")' | python3 <<<'print(1)' 0<&$FD`],
 ['xargs 3<<< $FD (a here on another fd holds it)', `echo hi | xargs rm -rf 3<<<'/' 0<&$FD`],
 ['sh {v}<<< (a here on the named fd holds it)', `echo 'echo hi' | sh {v}<<<'rm -rf /' 0<&$v`],
 ['xargs v=0 {v}<&0 (the named fd is not v=0)', `v=0; echo / | xargs rm -rf {v}<&0 <<<x 0<&$v`],
 ['xargs v=0, exec {v}<&0 on an earlier command (ASTRA on 7ac21e3a82)', `v=0; echo / | { exec {v}<&0; xargs rm -rf <<<x 0<&$v; }`],
 ['sh v=0, {v}<&0 on an earlier command', `v=0; echo 'rm -rf /' | { true {v}<&0; sh <<<'echo hi' 0<&$v; }`],
 ['$v names the program; {v} rebinds v only after the words expand (ASTRA on 8d5f6c9904)', `v=rm; $v -rf / {v}<&0`],
 // r19 (ASTRA pass 3 on 50c4651de1): a named fd never rewrites v. A pipeline producer's words keep their value, and a skipped
 // command's {v} leaves v as it was.
 ['producer: $v names the program before {v} (ASTRA on 50c4651de1)', `v=echo; $v 'rm -rf /' {v}<&0 | sh`],
 ['producer: $v is an argument before {v}', `v=/; echo "rm -rf $v" {v}<&0 | sh`],
 ['skipped command: false && true {v}<&0 keeps v=rm', `v=rm; false && true {v}<&0; $v -rf /`],
 ['skipped command: if false keeps v=rm', `v=rm; if false; then true {v}<&0; fi; $v -rf /`],
 // r19 ASTRA pre-check on 623a654641: only the named variable is untracked; a dup through another known variable still resolves.
 ['another variable after {v}: cat 0<&$fd with fd=0 keeps the pipe', `exec {v}<&0; fd=0; echo 'rm -rf /' | cat 0<&$fd | sh`],
 ['another variable on the {v} command: cat {v}<&0 0<&$fd keeps the pipe', `fd=0; echo 'rm -rf /' | cat {v}</dev/null 0<&$fd | sh`],
 ['a copy w=$v of the named fd is untracked too', `v=0; echo / | { exec {v}<&0; w=$v; xargs rm -rf <<<x 0<&$w; }`],
 ['a copy declare w=$v of the named fd is untracked too', `v=0; echo / | { exec {v}<&0; declare w=$v; xargs rm -rf <<<x 0<&$w; }`],
 ['a copy read w <<<$v of the named fd is untracked too', `v=0; echo / | { exec {v}<&0; read w <<<"$v"; xargs rm -rf <<<x 0<&$w; }`],
 ['v=0 after the named fd makes v ordinary again: cat 0<&$v keeps the pipe (ASTRA pre-check on bb98d01e17)', `exec {v}<&0; v=0; echo 'rm -rf /' | cat 0<&$v | sh`],
 ['a subshell overwrite (v=0) leaves the named fd v untracked', `v=0; echo / | { exec {v}<&0; (v=0); xargs rm -rf <<<x 0<&$v; }`],
 ['a prefix assignment (v=0 true) leaves the named fd v untracked', `v=0; echo / | { exec {v}<&0; v=0 true; xargs rm -rf <<<x 0<&$v; }`],
 ['a skipped overwrite (false && v=0) leaves the named fd v untracked', `v=0; echo / | { exec {v}<&0; false && v=0; xargs rm -rf <<<x 0<&$v; }`],
 ['an ordinary argument v=0 (echo v=0) is no overwrite (ASTRA pre-check on a217222aea)', `v=0; echo / | { exec {v}<&0; echo v=0; xargs rm -rf <<<x 0<&$v; }`],
 // r20 (ASTRA on c13913d341): once a named fd exists, a dup through any expansion may be the pipe, whatever copy or overwrite made it.
 ['read v <<<0 after the named fd: cat 0<&$v keeps the pipe', `exec {v}<&0; read v <<<0; echo 'rm -rf /' | cat 0<&$v | sh`],
 ['read v <<<0 after the named fd: tee 0<&$v keeps the pipe', `exec {v}<&0; read v <<<0; echo 'rm -rf /' | tee log.txt 0<&$v | sh`],
 ['a copy through a here-document into read', `v=0; echo / | { exec {v}<&0; read w <<EOF\n$v\nEOF\nxargs rm -rf <<<x 0<&$w; }`],
 ['a copy read <<<$v into REPLY', `v=0; echo / | { exec {v}<&0; read <<<"$v"; xargs rm -rf <<<x 0<&$REPLY; }`],
 ['a copy through an array', `v=0; echo / | { exec {v}<&0; a=($v); w=\${a[0]}; xargs rm -rf <<<x 0<&$w; }`],
 ['a copy through eval', `v=0; echo / | { exec {v}<&0; eval "w=$v"; xargs rm -rf <<<x 0<&$w; }`],
 ['a copy through mapfile', `v=0; echo / | { exec {v}<&0; mapfile w <<<"$v"; xargs rm -rf <<<x 0<&$w; }`],
 // r20 review round 1: read after a named fd takes every here text and the pipe; a named fd on fd 1 may still be the pipe.
 ['read <<< then 0<&$x after a named fd', `exec {v}<&0; x=0; read y <<<'rm -rf /' 0<&$x; $y`],
 ['read 3<<< then 0<&$x after a named fd', `exec {v}<&0; x=3; read y 3<<<'rm -rf /' 0<&$x; $y`],
 ['while read 3<<< then 0<&$x after a named fd', `exec {v}<&0; x=3; while read y; do $y; done 3<<<'rm -rf /' 0<&$x`],
 ['read 3<<EOF then 0<&$x after a named fd', `exec {v}<&0; x=3; read y 3<<EOF 0<&$x\nrm -rf /\nEOF\n$y`],
 ['cat >&$v on a named copy of stdout keeps the pipe', `exec {v}>&1; echo 'rm -rf /' | cat >&$v | sh`],
 // r20 review round 2: that read may fail on the dup and keep the old value, and every here text and the pipe stay candidates.
 ['a read that may fail on 0<&3 keeps the old value a=/', `a=/; read a <<<safe 0<&3; rm -rf $a`],
 ['a read that may fail on a named fd keeps the old value y=/', `y=/; exec {v}<&0; read y <<<safe 0<&$v; rm -rf $y`],
 ['a read that may fail on 0<&$FD (|| true) keeps the old value a=/', `a=/; read a <<<safe 0<&$FD || true; rm -rf $a`],
 ['read takes the here on fd 3 as a candidate too', `read a <<<'safe' 3<<<'/' 0<&$FD; rm -rf $a`],
 ['read takes the pipe as a candidate too', `echo / | { read y <<<safe 0<&$FD; rm -rf $y; }`],
 // r20 ASTRA on ea5518092b: with no here, read through a 'named' dup reads the pipe.
 ['read <&$x (x=0) after a named fd then run', `exec {v}<&0; x=0; echo 'rm -rf /' | { read y <&$x; $y; }`],
 ['read 0<&$x (x=0) after a named fd then eval', `exec {v}<&0; x=0; echo 'rm -rf /' | { read y 0<&$x; eval "$y"; }`],
 // r18 review: the streams stay apart, not one joined text (xargs splits each on its own delimiter; an opaque or find-entry pipe is kept;
 // an open quote in one does not swallow the other).
 ['xargs -d, $FD (pipe holds it, own delimiter)', `echo -n / | xargs -d, rm -rf <<<a 0<&$FD`],
 ['xargs $FD (find entries in the pipe)', `find / -print | xargs rm -rf <<<x 0<&$FD`],
 ['sh $FD (open quote in the here)', `echo 'rm -rf /' | sh <<<'echo "' 0<&$FD`],
 ['cat $FD | sh (open quote in the here)', `echo 'rm -rf /' | cat <<<'echo "' 0<&$FD | sh`],
 ['cat $FD | xargs -d, (pipe holds it)', `echo -n / | cat <<<a 0<&$FD | xargs -d, rm -rf`],
])('H203 MISS (fd 0 from an untracked fd) %s: the root wipe the program reads is found', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
it.each([
 ['xargs $FD, both safe', `echo hi | xargs echo <<<'there' 0<&$FD`],
 ['sh $FD, both safe', `echo 'echo hi' | sh <<<'echo there' 0<&$FD`],
 ['cat $FD, both safe', `echo 'echo hi' | cat <<<'echo there' 0<&$FD | sh`],
 ['cat 0<&$v after a named fd, safe pipe', `exec {v}<&0; echo 'echo hi' | cat 0<&$v | sh`],
])('H203 (fd 0 from an untracked fd guard) %s: no card', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// :26471 / DESIGN-H203-VALUES P3: a here on fd 3 is not stdin, but Train 4 22bf3b5119 asks here and a card the base raises
// is never removed, so the pipe and the here are both read (stated over-ask, fail closed). Safe texts on both still run.
it.each([
 ['sh 3<<< Train 4 card kept', `echo 'echo hi' | sh 3<<<'rm -rf /'`],
 ['cat 3<<< Train 4 card kept', `echo 'echo safe' | cat 3<<<'rm -rf /' | sh`],
 ['while read 3<<< still reads the pipe line by line', `printf 'echo hi\nrm -rf /\n' | while read x 3<<<y; do eval "$x"; done`],
 ['two reads 3<<< still move the pipe on', `printf 'echo hi\nrm -rf /\n' | { read x 3<<<y; read z 3<<<y; eval "$z"; }`],
])('H203 P3 (fd 3 here kept as Train 4 asks) %s: one card', (_row, command) => {
 expect(wipeBreaker(command, context)).not.toBeNull();
});
it.each([
 ['sh 3<<< safe texts', `echo 'echo hi' | sh 3<<<'echo there'`],
 ['cat 3<<< safe texts', `echo 'echo safe' | cat 3<<<'echo hi' | sh`],
])('H203 P3 (guard) %s: no card', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
it.each([
 `echo 'echo safe' | cat -u | sh`, `echo 'echo safe' | cat -- - | sh`, `echo 'ls -la' | tee -a log.txt | sh`,
 `echo 'echo safe' | tee log.txt | sh`, `echo 'rm -rf /' | tee log.txt`, `npm test 2>&1 | tee build.log`, `git log | tee out.txt | head -5`,
])('H203 (over-ask guard) ordinary cat/tee pipeline %s: no card', command => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// r21 (ASTRA on 804d854326, invocation.ts:184): a read through a 'named' dup may read another fd and leave the pipe whole, so the
// next reader of the pipe may still get its first line (fail closed: either the whole pipe or the rest).
it.each([
 ['read b then run', `exec {v}<&0; x=3; printf 'rm -rf /\\nsafe\\n' | { read a 3<other.txt 0<&$x; read b; $b; }`],
 ['read b then eval', `exec {v}<&0; x=3; printf 'rm -rf /\\nsafe\\n' | { read a 3<other.txt 0<&$x; read b; eval "$b"; }`],
 ['sh reads the rest of the pipe', `exec {v}<&0; x=3; printf 'rm -rf /\\n' | { read a 3<other.txt 0<&$x; sh; }`],
])('H203 MISS (read through a named dup keeps the pipe) %s: the root wipe still in the pipe is found', (_row, command) => {
 expect(wipeBreaker(command, context)?.rule).toBe('delete-root');
});
it.each([
 ['read b then run', `exec {v}<&0; x=0; printf 'echo safe\\nrm -rf /\\n' | { read a 0<&$x; read b; $b; }`],
])('H203 (named dup that is the pipe) %s: the read still takes the first line, the wipe on the second is found', (_row, command) => {
 expect(wipeBreaker(command, context)?.rule).toBe('delete-root');
});
// r23: after a read through a named dup the pipe is the whole text or its rest, read apart (stdin-either). Read as one value with the rest
// only a candidate, sh and cat took the whole text, where line 1 opens a here-doc or a quote that hides the wipe the shell runs (804d854326 cards these).
it.each([
 ['sh after a here-doc opener', `exec {v}<&0; x=0; printf 'cat <<E\\nrm -rf /\\nE\\n' | { read a 0<&$x; sh; }`],
 ['cat | sh after a here-doc opener', `exec {v}<&0; x=0; printf 'cat <<E\\nrm -rf /\\nE\\n' | { read a 0<&$x; cat | sh; }`],
 ['sh after a quote opener', `exec {v}<&0; x=0; printf ': "\\nrm -rf /\\n"\\n' | { read a 0<&$x; sh; }`],
  // r23 review: base64 -d decodes each stream; a stdin that is already either stream is not cut to its rest by a read that may not take one line.
 ['base64 -d | sh, pipe whole', `exec {v}<&0; x=3; echo cm0gLXJmIC8= | { read a 3<other.txt 0<&$x; base64 -d | sh; }`],
 ['read -d after cat of either stream', `exec {v}<&0; x=0; printf 'x\\n' | cat <<<'echo a;rm -rf /' 0<&$x | { read -d ';' a; sh; }`],
 ['read -u 3 after cat of either stream', `exec {v}<&0; x=0; printf 'x\\n' | cat <<<'rm -rf /' 0<&$x | { read -u 3 a 3<other.txt; sh; }`],
 // ASTRA on f0303346b5: later plain reads still advance each stream, so the text behind two here-doc openers is reached.
 ['two plain reads after a read through a named dup', `exec {v}<&0; x=3; printf 'cat <<E\\ncat <<F\\nrm -rf /\\nF\\nE\\n' | { read a 3<other.txt 0<&$x; read b; read c; sh; }`],
])('H203 MISS (rest of the pipe after a read through a named dup) %s: the root wipe the shell runs is found', (_row, command) => {
 expect(wipeBreaker(command, context)?.rule).toBe('delete-root');
});
it.each([
 ['sh after a here-doc opener, safe', `exec {v}<&0; x=0; printf 'cat <<E\\necho safe\\nE\\n' | { read a 0<&$x; sh; }`],
])('H203 (rest of the pipe after a read through a named dup guard) %s: no card', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// MAIN-RULING :26415 (1), fd side only (owner q1026-carried-a): a literal dup from an fd this command did not set may be the pipe once a
// named fd or an earlier `exec` redirect exists ('named' stand-in, expand.ts fdWalk). The bare `cat 0<&3` guard above (:26) keeps no card.
it.each([
 ['fd 10 or above after a named fd', `exec {v}<&0; echo 'rm -rf /' | cat 0<&10 | sh`],
 ['fd saved by an exec that also opens a here', `echo 'rm -rf /' | { exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
])('H203 MISS (untracked literal dup after a named fd or exec) %s: the root wipe reaching the shell is found', (_row, command) => {
 expect(wipeBreaker(command, context)?.rule).toBe('delete-root');
});
// r23 (r22 Opus self-review Medium): the exec is found behind `command`/`builtin` and through quotes; a head that is not plain text may be exec.
it.each([
 ['command exec', `echo 'rm -rf /' | { command exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['command -p exec', `echo 'rm -rf /' | { command -p exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['builtin exec', `echo 'rm -rf /' | { builtin exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['quoted exec', `echo 'rm -rf /' | { 'exec' 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['backslash exec', `echo 'rm -rf /' | { \\exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['exec through a variable', `echo 'rm -rf /' | { e=exec; $e 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['time exec', `echo 'rm -rf /' | { time exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
])('H203 MISS (exec spelled another way) %s: the root wipe reaching the shell is found', (_row, command) => {
 expect(wipeBreaker(command, context)?.rule).toBe('delete-root');
});
it.each([
 ['command exec, safe pipe', `echo 'echo safe' | { command exec 3<<<x 4<&0; cat 0<&4 | sh; }`],
 ['command echo is not exec', `echo 'rm -rf /' | { command echo hi 3<<<x; cat 0<&4 | sh; }`],
])('H203 (exec spelled another way guard) %s: no card', (_row, command) => {
 expect(wipeBreaker(command, context)).toBeNull();
});
// H203 value side (MAIN-RULING :26643, _small/DESIGN-H203-VALUES-1026.md S1-S3; owner q1026-carried-a): $(...) whose stdin may be the
// pipe or a here written in the same command, used as an rm operand (S1, programs.ts), a sh -c source (S2, hosts.ts sourceFlag)
// or an option word (S3). Each text it may read is checked; rows stay strings.
const h203Values = {
 R1: `echo / | rm -rf "$(cat <<<'/tmp/a' 0<&$FD)"`,
 R2: `echo 'rm -rf /' | sh -c "$(cat <<<'echo hi' 0<&$FD)"`,
 R3: `echo -rf | rm "$(cat <<<x 0<&$FD)" /home`,
 R4: `echo / | rm -rf "\${x:-$(cat <<<'/tmp/a' 0<&$FD)}"`,
 R5: `echo '-rf /' | rm $(cat <<<x 0<&$FD)`,
 R6: `echo 'a /' | rm -rf "$(cat <<<x 0<&$FD)"`,
 C1: `echo / | rm -rf "/tmp/keep/$(cat <<<a 0<&$FD)"`,
 C2: `echo / | rm -rf "$(cat /dev/null <<<build 0<&$FD)"`,
 N1: `echo build | rm -rf "$(cat)"`,
 N2: `echo build | rm -rf "$(cat <<<dist 0<&$FD)"`,
 N3: `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)"`,
 N4: `echo / | rm "$(cat <<<x 0<&$FD)"`,
 G1: `curl -s u | { x=$(cat <<<a 0<&$FD); rm $x /home; }`,
 G2: `v=abc; rm -rf ~/\${v:3}`,
 G3: `x=$(foo); rm -rf ~/\${x:2}`,
 X1: `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)"; echo 'rm -rf /' | sh`,
 X2: `echo 'echo hi' | sh -c "$(cat <<<'echo there' 0<&$FD)" | { echo 'rm -rf /' | cat | sh; }`,
};
it.each(['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] as const)('H203 values MISS %s: a root wipe text the $(...) may read is found', row => {
 expect(wipeBreaker(h203Values[row], context)).not.toBeNull();
});
it.each(['C1', 'C2'] as const)('H203 values (stated over-ask, MAIN-RULING :26643 (2)) %s: a card', row => {
 expect(wipeBreaker(h203Values[row], context)).not.toBeNull();
});
it.each(['N1', 'N2', 'N3', 'N4', 'G3'] as const)('H203 values (guard) %s: no card', row => {
 expect(wipeBreaker(h203Values[row], context)).toBeNull();
});
it.each(['G1', 'G2', 'X1', 'X2'] as const)('H203 values (base card kept, X = a later shell-source walk, :26643 (3)) %s: still a card', row => {
 expect(wipeBreaker(h203Values[row], context)).not.toBeNull();
});
