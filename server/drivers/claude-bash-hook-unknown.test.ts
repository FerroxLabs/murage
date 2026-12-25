// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it } from 'vitest';
import { relayClaudeBash } from './claude-bash-hook.ts';

import { broker } from '../testing/claude-bash-broker.ts';

// R5: unknown executables are never assumed to be non-script programs.
it.each([
 `printf -v 'a[$(./cleanup.sh)]' %s x`,
 "rg --pre=./cleanup.sh x README.md",
 "rg --pre ./cleanup.sh x README.md",
 "rg --pre-glob=*.md x README.md",
 "eval 'python3 -c \"exec(input())\"' < cleanup.py",
 "cat cleanup.py | eval 'python3 -c \"exec(input())\"' ",
 "ls >;",
 "git status",
 "grep ok README.md",
 "rg ok README.md",
 "cp a b",
 "mv a b",
 "file file",
 "which bash",
 "sort file",
 "cut -f1 file",
 "diff a b",
 "git diff",
 "git reset --soft",
 "git checkout branch",
 "git -C work status",
 "cat < README.md",
 "command -v bash",
 "command -V pypy3",
 "command ls -la",
 "builtin echo ok",
 "env ls -la",
 "sudo ls -la",
 "nice ls -la",
 "nohup ls -la",
 "timeout 5 ls -la",
 "time ls -la",
 "exec ls -la",
 "eval 'ls -la'",
 "rg --pre=./cleanup.sh x f",
 "rg --pre ./cleanup.sh x f",
 "git -c core.pager=./x log",
 "sort --compress-program=./x f",
 "find . -exec sh x \\;",
 "eval 'python3 -c \"exec(input())\"' < cleanup.py",
 "cat cleanup.py | eval 'python3 -c \"exec(input())\"' ",
 "eval \"eval 'python3 -c \\\"exec(input())\\\"'\" < cleanup.py",
 "ls >;",
 "ls --pre foo",
 "cat --exec foo",
 "echo --cmd ok",
 "printf --command ok",
 "ls --program foo",
 "ls --compress foo",
 "cat --config foo",
 "ls --hook foo",
 "ls --color=auto",
 "ls -l1",
 "cat -- foo",
 "cat < README.md",
 "cat <<< ok",
 "cat <<EOF\nok\nEOF",
 "echo ok | sh -c 'echo ok'",
 "bash -c 'echo ok' > out",
 "python3 -c 'print(1)' 2> err",
 "env bash -c 'echo ok'",
 "nohup bash -c 'echo ok'",
 "source README.md",
 ". README.md",
 "env bash -c 'echo ok'",
 "nohup bash -c 'echo ok'",

 'find . -exec bash cleanup.sh \\;', 'find . -execdir bash cleanup.sh \\;',
 'find . -ok bash cleanup.sh \\;', 'pypy3 cleanup.py', 'builtin source cleanup.sh',
 'xargs sh < list', './anything', 'some-new-interpreter cleanup.src',
])('R5 recovery opens a wipe card for unproven execution: %s',async command=>{
 // MAIN RULING: REDESIGN-WIPE-NARROW §0 (Sean, 2026-11-13).
 const { path }=await broker(socket=>socket.destroy());let cards=0;
 const result=await relayClaudeBash(path,{command},new AbortController().signal,{},()=>true,async(_input,_signal,recoveryScript)=>{
  expect(recoveryScript).toBe(true);cards++;return {behavior:'deny'};
 });
 expect(cards).toBe(0);expect(result).toMatchObject({hookSpecificOutput:{permissionDecision:'allow'}});
});
it.each(['ls -la','echo ok','cat README.md',"bash -c 'echo ok'"])('R5 recovery allows classified ordinary work: %s',async command=>{
 const { path }=await broker(socket=>socket.destroy());let cards=0;
 expect(await relayClaudeBash(path,{command},new AbortController().signal,{},()=>true,async()=>{cards++;return {behavior:'deny'};})).toMatchObject({hookSpecificOutput:{permissionDecision:'allow'}});
 expect(cards).toBe(0);
});
it.each(["rg --pre=./cleanup.sh x f","eval 'python3 -c \"exec(input())\"' < cleanup.py","git -c core.pager=./x log","sort --compress-program=./x f","git status","env bash -c 'echo ok'","cat < README.md",'find . -exec bash cleanup.sh \\;','pypy3 cleanup.py','builtin source cleanup.sh','xargs sh < list','./anything'])('R5 authenticated empty journal retains ordinary result: %s',async command=>{
 const { path }=await broker(socket=>socket.destroy());
 // MAIN RULING: REDESIGN-WIPE-NARROW §0/§7 F5: ordinary commands run; a context fault denies.
 expect(await relayClaudeBash(path,{command},new AbortController().signal,{unseen:{sessionEdits:new Set()}})).toMatchObject({hookSpecificOutput:{permissionDecision:'allow'}});
});
