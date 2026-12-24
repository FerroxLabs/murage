// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-memguard (Sean 12-21): a bot that reads its OWN workspace notes with `cd <own workspace> && grep ... *.md` was held
// by the folder-not-known card (P5) as a key read at every level, Full access included. The engine handed no HOME, so the
// `cd ~/...` could not be placed. These rows run the real producer (prepareShellJudgement) and the real verdict with the
// fields the server passes (server/index.ts routineTurnApproval context). Fixture names only.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoVerdict, prepareShellJudgement, type AutoVerdict } from './auto-approve.ts';

let home = '';
const ws = (id = 'bot-sable') => join(home, '.murage', 'workspaces', id);
const FULL = { id: 'bot-sable', autoApprove: true, fullAccess: true };
const AUTO = { id: 'bot-sable', autoApprove: true };
const ASK = { id: 'bot-sable', autoApprove: false };
const SEAN = 'cd ~/.murage/workspaces/bot-sable/memory/ && grep -n "deploy" open-threads.md episodic-*.md';

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'memguard-'));
  vi.stubEnv('HOME', home);
  for (const id of ['bot-sable', 'bot-other']) {
    mkdirSync(join(ws(id), 'memory'), { recursive: true });
    for (const name of ['open-threads.md', 'episodic-2026-12-20.md']) writeFileSync(join(ws(id), 'memory', name), 'fixture note\n');
  }
  // a folder that links out of the workspace
  mkdirSync(join(home, 'outside'), { recursive: true });
  writeFileSync(join(home, 'outside', 'episodic-1.md'), 'fixture\n');
  symlinkSync(join(home, 'outside'), join(ws(), 'linked'));
  // `a` is a link to x/y inside the workspace: physically a/../.. is the workspace, logically (`cd`) it is workspaces/
  mkdirSync(join(ws(), 'x', 'y'), { recursive: true });
  symlinkSync(join(ws(), 'x', 'y'), join(ws(), 'a'));
  mkdirSync(join(ws(), 'bot-other', 'memory'), { recursive: true });
  writeFileSync(join(ws(), 'bot-other', 'memory', 'episodic-1.md'), 'fixture\n');
  // a notes folder holding a link to a key file, and one holding a key-named file
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id_fixture'), 'not a key\n');
  mkdirSync(join(ws(), 'linkednotes'), { recursive: true });
  writeFileSync(join(ws(), 'linkednotes', 'episodic-1.md'), 'fixture\n');
  symlinkSync(join(home, '.ssh', 'id_fixture'), join(ws(), 'linkednotes', 'episodic-2.md'));
  mkdirSync(join(ws(), 'secretnotes'), { recursive: true });
  writeFileSync(join(ws(), 'secretnotes', 'episodic-1.md'), 'fixture\n');
  writeFileSync(join(ws(), 'secretnotes', '.env'), 'FIXTURE=1\n');
});
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

/** The server's path: the shell judgement prepared with the engine's handed HOME (none here), then the verdict. */
async function judge(bot: Record<string, unknown>, command: string, driver?: 'claude', engineHome = home): Promise<AutoVerdict> {
  const prepared = await prepareShellJudgement(command, { targets: new Map([[ws(), 'start']]) }, driver ? { driver } as never : {});
  return autoVerdict(bot as never, 'Bash', command, {
    ownerStarted: true, fullAccessOrigin: 'owner', outsideRead: null, commandText: command, commandCwd: ws(), workFolder: ws(),
    dataDir: join(home, '.murage'), unseen: { platform: 'posix' }, promptFacts: { cwd: ws(), home: engineHome },
    // outside-wire.ts outsideContextFields: the engine's PATH lookup (the programs it would run), as the server hands it
    readOnlyHooks: { cwd: ws(), lookupProgram: (name: string) => `/usr/bin/${name}` },
    shellCwdPrepared: true, globExpansionRule: prepared.rule ?? undefined, globFindings: prepared.expansions.map(result => result.outcome),
  } as never);
}
const held = (verdict: AutoVerdict) => `${verdict.approve === null ? 'ask' : 'run'}:${verdict.source}`;

it('T:sean-full Sean\'s command on its own notes runs at Full access', async () => {
  expect(held(await judge(FULL, SEAN))).toBe('run:full-access');
});
it('T:sean-auto Sean\'s command on its own notes runs at Auto', async () => {
  expect(held(await judge(AUTO, SEAN))).toBe('run:auto-mode');
});
it('T:sean-ask Sean\'s command asks at Ask as an ordinary card, not as a key read', async () => {
  expect(held(await judge(ASK, SEAN))).toBe('ask:no-grant');
});
it('T:sean-floor an unproven Claude start (every cd unknown) still runs the own-notes read at Auto', async () => {
  expect(held(await judge(AUTO, SEAN, 'claude'))).toBe('run:auto-mode');
});
it('T:other-bot another bot\'s workspace notes still ask as a key read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-other/memory/ && grep -n "deploy" open-threads.md episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:data-dir the data folder itself (messages.db, *.json) still asks as a key read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/ && grep -n "deploy" messages.db *.json'))).toBe('ask:sensitive-guard');
});
it('T:dotdot a `..` climb that cd takes out of the workspace still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/a/../../bot-other/memory && grep -n "deploy" episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:link-out a workspace folder that links out still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/linked && grep -n "deploy" episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:link-entry a notes folder holding a link (to a key file) still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/linkednotes && grep -n "deploy" episodic-*'))).toBe('ask:sensitive-guard');
});
it('T:secret-entry a notes folder holding a key file (.env) still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/secretnotes && grep -n "deploy" *'))).toBe('ask:sensitive-guard');
});
it('T:secret-literal a key file named inside the own workspace still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/secretnotes && grep -n "deploy" .env episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:write a write to the own notes is not a read and still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/memory/ && sed -i s/a/b/ episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:semicolon a cd joined by `;` (a failed cd leaves the shell elsewhere) still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/memory/; grep -n "deploy" episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:uniq a pattern given to a program with an output operand (uniq in out) still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/memory/ && uniq episodic-*.md'))).toBe('ask:sensitive-guard');
});

// q1026-memguard r4 (ASTRA :42779, FABLE :42780, MAIN :42788): the brief's secret files the shared key rows do not name,
// anywhere below the folder (a recursive read picks a sub-folder), and folders the waiver cannot place.
const SECRET_FILES = { keynotes: 'deploy.key', pemnotes: 'server.pem', tokennotes: 'tokens.json', authnotes: 'auth.json', crednotes: 'credentials', oauthnotes: 'oauth.json', envnotes: 'prod.env' };
beforeAll(() => {
  for (const [folder, name] of Object.entries(SECRET_FILES)) {
    mkdirSync(join(ws(), folder), { recursive: true });
    writeFileSync(join(ws(), folder, 'episodic-1.md'), 'fixture\n');
    writeFileSync(join(ws(), folder, name), 'not a secret\n');
  }
  mkdirSync(join(ws(), 'deepnotes', 'sub'), { recursive: true });
  writeFileSync(join(ws(), 'deepnotes', 'episodic-1.md'), 'fixture\n');
  writeFileSync(join(ws(), 'deepnotes', 'sub', 'deploy.key'), 'not a secret\n');
});
it('T:key-entry a notes folder holding deploy.key still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/keynotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:pem-entry a notes folder holding server.pem still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/pemnotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:tokens-entry a notes folder holding tokens.json still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/tokennotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:auth-entry a notes folder holding auth.json still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/authnotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:cred-entry a notes folder holding credentials still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/crednotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:deep-entry a key file in a sub-folder a recursive pattern read reaches still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/deepnotes && grep -rn "deploy" *'))).toBe('ask:sensitive-guard');
});
it('T:quoted-tilde a quoted "~/..." folder (a folder named ~ where the shell is) still asks', async () => {
  expect(held(await judge(FULL, 'cd "~/.murage/workspaces/bot-sable/memory" && grep -n "deploy" episodic-*.md'))).toBe('ask:sensitive-guard');
});
it('T:dot-glob a pattern starting with a dot (can pick .. on older bash) still asks (held before this waiver)', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/memory/ && grep -rn "deploy" .*'))).toBe('ask:sensitive-guard');
});
it('T:other-home an engine whose known HOME is another folder still asks for ~/', async () => {
  expect(held(await judge(FULL, SEAN, undefined, join(home, 'elsewhere')))).toBe('ask:sensitive-guard');
});
it('T:oauth-entry a notes folder holding oauth.json still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/oauthnotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:env-entry a notes folder holding prod.env still asks for a pattern read', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/envnotes && cat *'))).toBe('ask:sensitive-guard');
});
it('T:literal-out a named file outside the folder next to the pattern still asks', async () => {
  expect(held(await judge(FULL, 'cd ~/.murage/workspaces/bot-sable/memory/ && grep -n "deploy" episodic-*.md ../keynotes/deploy.key'))).toBe('ask:sensitive-guard');
});

// q1026-memguard r8 (FABLE :42917, MAIN :43253/:43265): the waiver holds only when the whole text after the cd matches one
// grammar, `STAGE ( | STAGE )*`. Every shape outside it keeps the card. `M` is the memory folder of the own workspace.
const M = 'cd ~/.murage/workspaces/bot-sable/memory/ && ';
it('T:bare-cd outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cd && grep -rn "deploy" *`))).toBe('ask:sensitive-guard'); });
it('T:semicolon-rest outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}ls; cat *`))).toBe('ask:sensitive-guard'); });
it('T:or-or outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}ls || cat *`))).toBe('ask:sensitive-guard'); });
it('T:second-and outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}ls && cat *`))).toBe('ask:sensitive-guard'); });
it('T:background outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy * & cat *`))).toBe('ask:sensitive-guard'); });
it('T:newline outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}ls\ncat *`))).toBe('ask:sensitive-guard'); });
it('T:subshell outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}(cat *)`))).toBe('ask:sensitive-guard'); });
it('T:redirect-in outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md < open-threads.md`))).toBe('ask:sensitive-guard'); });
it('T:redirect-out outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md > out.md`))).toBe('ask:sensitive-guard'); });
it('T:subst-dollar outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n "$(cat open-threads.md)" episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:subst-backquote outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n \`cat open-threads.md\` episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:variable outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md $HOME`))).toBe('ask:sensitive-guard'); });
it('T:assignment outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}LC_ALL=C grep -n deploy episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:backslash-dots outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -rn deploy *.md \\.\\.`))).toBe('ask:sensitive-guard'); });
it('T:quoted-dotdot outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md '../x'`))).toBe('ask:sensitive-guard'); });
it('T:quoted-abs outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md "/etc/x"`))).toBe('ask:sensitive-guard'); });
it('T:tilde-operand outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md ~`))).toBe('ask:sensitive-guard'); });
it('T:long-option-file outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n --file=open-threads.md episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:outside-list outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}od -c episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:uniq-file outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | uniq open-threads.md`))).toBe('ask:sensitive-guard'); });
it('T:sort-file outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | sort open-threads.md`))).toBe('ask:sensitive-guard'); });
it('T:later-cat-file outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md | cat open-threads.md`))).toBe('ask:sensitive-guard'); });
// one row per clause of the word tests this replaces (77570b764f auto-approve.ts:1657-1659)
it('T:c1657-incomplete outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-backslash outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic\\-*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-slash outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy ./episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-tilde outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy ~*`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-dollar outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy \${N}*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-backquote outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy \`echo e\`*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1657-glob-percent outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy %*.md`))).toBe('ask:sensitive-guard'); });
it('T:c1659-slash outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md sub/notes.md`))).toBe('ask:sensitive-guard'); });
it('T:c1659-dollar outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md "$N"`))).toBe('ask:sensitive-guard'); });
it('T:c1659-backquote outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md "\`echo x\`"`))).toBe('ask:sensitive-guard'); });
it('T:c1659-tilde outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md '~x'`))).toBe('ask:sensitive-guard'); });
it('T:c1659-dotdot outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md ..`))).toBe('ask:sensitive-guard'); });
// an option takes a value anywhere: the path rule is on every word (MAIN :43265)
it('T:f-dotdot outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -f ../x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:f-abs outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -f /etc/x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:f-tilde outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -f '~/x' episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:f-glued outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -f../x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:file-equals outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep --file=../x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:e-value outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -e /x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:m-value outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -m ../x deploy episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:head-n-value outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}head -n ../x episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:tail-c-value outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}tail -c ~ episodic-*.md`))).toBe('ask:sensitive-guard'); });
it('T:dot-question outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -rn deploy .?`))).toBe('ask:sensitive-guard'); });
it('T:later-grep-r outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep -r deploy`))).toBe('ask:sensitive-guard'); });
it('T:later-sort-out outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | sort -oout`))).toBe('ask:sensitive-guard'); });
it('T:cd-word outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md | grep cd`))).toBe('ask:sensitive-guard'); });
it('T:later-glob outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep *.md`))).toBe('ask:sensitive-guard'); });
// a later filter reads the pipe only: an option letter that names a file, a folder or an output keeps the card, even glued
// (each value holds none of the other refused letters, so each row is held by its own letter)
it('T:later-grep-e outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep -ewatch open-threads.md`))).toBe('ask:sensitive-guard'); });
it('T:later-grep-f outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep -fpats`))).toBe('ask:sensitive-guard'); });
it('T:later-grep-d outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep -dskip deploy`))).toBe('ask:sensitive-guard'); });
it('T:later-grep-D outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | grep -Dskip deploy`))).toBe('ask:sensitive-guard'); });
it('T:later-sort-T outside the grammar, keeps the card', async () => { expect(held(await judge(FULL, `${M}cat episodic-*.md | sort -Tdata`))).toBe('ask:sensitive-guard'); });
it('T:values a read in the grammar runs at Full access', async () => { expect(held(await judge(FULL, `${M}grep -n -e deploy -m 5 episodic-*.md`))).toBe('run:full-access'); });
it('T:head-n a read in the grammar runs at Full access', async () => { expect(held(await judge(FULL, `${M}head -n 5 episodic-*.md`))).toBe('run:full-access'); });
it('T:tail-c a read in the grammar runs at Full access', async () => { expect(held(await judge(FULL, `${M}tail -c 100 episodic-*.md`))).toBe('run:full-access'); });
it('T:pipe a read in the grammar runs at Full access', async () => { expect(held(await judge(FULL, `${M}grep -n deploy episodic-*.md | sort | uniq -c | head -5`))).toBe('run:full-access'); });
