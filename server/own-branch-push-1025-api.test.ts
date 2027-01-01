// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-u-own-branch-push (BUILD-PLAN-1025 U3, upstream U-F9): a bot pushes code only to a branch of its own, never
// to the default branch and never by force. At Full access a push that lands on the default branch (main, master, or the
// one the repository's remote HEAD names) waits for the owner; a push to the bot's own branch runs. No limits keeps its
// wipe-only cards (Sean 11-12). Booted server, the owner's proven send, a POSIX shell question
// (server/testing/perm-tool-rig-1023.ts). The fake engine never runs the command; the repositories are real git folders.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { permToolRig, type PermToolRig } from './testing/perm-tool-rig-1023.ts';

const root = mkdtempSync(join(tmpdir(), 'own-branch-push-')).replaceAll('\\', '/');
const gitConfig = join(root, 'gitconfig');
writeFileSync(gitConfig, '');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' });
const repo = (name: string, branch: string, remoteHead?: string): string => {
  const dir = `${root}/${name}`;
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'remote', 'add', 'origin', 'https://example.invalid/team/widgets.git');
  if (remoteHead) {
    // what `git remote set-head` leaves: the pointer and the branch ref it names (git only points HEAD at a fetched branch)
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${remoteHead}`);
    writeFileSync(join(dir, '.git', 'refs', 'remotes', 'origin', remoteHead), '0123456789abcdef0123456789abcdef01234567\n');
  }
  return dir;
};
// the bot works on its own branch; the remote's default branch is `trunk` (learned from refs/remotes/origin/HEAD)
const OWN = repo('own', 'bot/notes', 'trunk');
// a checkout sitting on the default branch: a push with no refspec lands on main
const ON_MAIN = repo('on-main', 'main');
// a branch of another name whose upstream is main, pushed with push.default=upstream: a bare push lands on main
const TRACKS_MAIN = repo('tracks-main', 'bot/fix');
git(TRACKS_MAIN, 'config', 'branch.bot/fix.remote', 'origin');
git(TRACKS_MAIN, 'config', 'branch.bot/fix.merge', 'refs/heads/main');
git(TRACKS_MAIN, 'config', 'push.default', 'upstream');
// a detached HEAD: `HEAD` names no branch Murage can read
const DETACHED = repo('detached', 'bot/x');
writeFileSync(join(DETACHED, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');

// config spellings the first version read wrongly: mixed-case keys, a remote that mirrors, an include, a reftable repository
const MIXED = repo('mixed', 'bot/m');
writeFileSync(join(MIXED, '.git', 'config'), '[core]\n\tbare = false\n[Remote "origin"]\n\tUrl = https://example.invalid/team/widgets.git\n\tPush = refs/heads/*:refs/heads/main\n');
const MIRROR = repo('mirror', 'bot/n');
git(MIRROR, 'config', 'remote.origin.mirror', 'true');
const INCLUDED = repo('included', 'bot/i');
git(INCLUDED, 'config', 'include.path', '../elsewhere');
const REFTABLE = repo('reftable', 'bot/r');
writeFileSync(join(REFTABLE, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
git(REFTABLE, 'config', 'extensions.refStorage', 'reftable');
// a remote whose name holds a slash names its default branch in refs/remotes/up/stream/HEAD
const SLASHED = repo('slashed', 'bot/s');
mkdirSync(join(SLASHED, '.git', 'refs', 'remotes', 'up', 'stream'), { recursive: true });
writeFileSync(join(SLASHED, '.git', 'refs', 'remotes', 'up', 'stream', 'HEAD'), 'ref: refs/remotes/up/stream/develop\n');
// an alias of a push
const ALIASED = repo('aliased', 'bot/a');
git(ALIASED, 'config', 'alias.p', 'push');
// an alias that forces, a deprecated dotted header that maps a push, and a remote whose HEAD pointer is gone
// (what `git remote set-head origin -d` in an earlier tool call leaves: nothing names the default branch)
const FORCER = repo('forcer', 'bot/f', 'trunk');
git(FORCER, 'config', 'alias.pf', 'push --force');
const DOTTED = repo('dotted', 'bot/d', 'trunk');
writeFileSync(join(DOTTED, '.git', 'config'), '[core]\n\tbare = false\n[remote.origin]\n\turl = https://example.invalid/team/widgets.git\n\tpush = refs/heads/*:refs/heads/main\n');
const HEADLESS = repo('headless', 'bot/h');
// a pointer a bot forged: HEAD names a branch that was never fetched (the real default branch, develop, is not named anywhere)
const FORGED = repo('forged', 'bot/g');
mkdirSync(join(FORGED, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
writeFileSync(join(FORGED, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/bot-decoy\n');
// an alias that names another alias that forces
const CHAINED = repo('chained', 'bot/c', 'trunk');
git(CHAINED, 'config', 'alias.pf', 'push --force');
git(CHAINED, 'config', 'alias.x', 'pf');
// a name the repository config and the user's config both define: the repository's force wins in git
const DOUBLE = repo('double', 'bot/u', 'trunk');
git(DOUBLE, 'config', 'alias.pu', 'push --force');

const TO_DEFAULT = [
  `git -C ${OWN} push origin HEAD:main`,
  `git -C ${OWN} push origin bot/notes:master`,
  `git -C ${OWN} push origin trunk`,
  `git -C ${OWN} push origin HEAD:refs/heads/trunk`,
  `git -C ${OWN} push --all origin`,
  `git -C ${ON_MAIN} push`,
  `git -C ${ON_MAIN} push -u origin HEAD`,
  `cd ${ON_MAIN} && git push origin main`,
  `git -C ${TRACKS_MAIN} push`,
  `git -C ${DETACHED} push origin HEAD`,
  // a long option written short
  `git -C ${OWN} push --al origin`,
  `git -C ${OWN} push --branch origin`,
  // the dry run that the last flag turns off
  `git -C ${OWN} push --dry-run --no-dry-run origin HEAD:main`,
  // the branch changes on the line before the push, and the folder and the git dir move
  `cd ${OWN} && git checkout main && git push`,
  `cd ${OWN} && git switch main; git push origin HEAD`,
  `cd ${OWN} && git merge bot/other && git push`,
  // the same moves with every git command naming the folder, so the facts of the folder are the ones read before the line ran
  `git -C ${OWN} checkout main && git -C ${OWN} push`,
  `git -C ${OWN} switch main; git -C ${OWN} push origin HEAD`,
  `git -C ${OWN} merge bot/other && git -C ${OWN} push`,
  `cd ${OWN} && git rebase bot/other && git push`,
  `cd ${OWN} && pushd ${ON_MAIN} && git push`,
  `cd "${OWN}" && env -C "${ON_MAIN}" git push`,
  `cd "${OWN}" && env --chdir="${ON_MAIN}" git push origin HEAD`,
  `export git_dir=${ON_MAIN}/dotgit; git -C ${OWN} push`,
  `printf 'ref: refs/heads/main\\n' > ${OWN}/.git/HEAD && git -C ${OWN} push`,
  `git -C ${root} -C on-main push`,
  // config the first version did not read
  `git -C ${MIXED} push`,
  `git -C ${MIRROR} push`,
  `git -C ${INCLUDED} push`,
  `git -C ${REFTABLE} push`,
  `git -C ${SLASHED} push origin develop`,
  // the remote's HEAD is deleted on the line, and the default branch it named was read before
  `cd ${OWN} && git remote set-head origin -d && git push origin HEAD:trunk`,
  // a push by another name
  `cd ${OWN} && eval git push origin HEAD:main`,
  `git -c alias.up=push -C ${OWN} up origin HEAD:main`,
  `git -C ${ALIASED} p origin bot/a`,
  `git -C ${OWN} subtree push --prefix=lib origin bot/notes`,
  // a -c that is not an alias keeps the default branch the remote's HEAD names
  `git -c color.ui=false -C ${OWN} push origin HEAD:trunk`,
  // the alias name is matched as git matches it (config keys are lower case), and a value Murage cannot read is a push it cannot place
  `git -C ${ALIASED} P origin bot/a`,
  `A='push origin HEAD:main' git --config-env=alias.x=A -C ${OWN} x`,
  `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='push origin HEAD:main' git -C ${OWN} x`,
  // the deprecated dotted header [remote.origin] maps a push like [remote "origin"]
  `git -C ${DOTTED} push`,
  // nothing names the remote's default branch (HEAD pointer deleted in an earlier call, or never set): fail closed
  `git -C ${HEADLESS} push origin HEAD:develop`,
  `git -C ${HEADLESS} push`,
  // a remote written as an address names no remote whose default branch is known
  `git -C ${OWN} push https://example.invalid/other/widgets.git HEAD:develop`,
  // a push another program starts with arguments it is handed
  `echo origin | xargs git -C ${OWN} push`,
  `echo origin | xargs /usr/bin/git -C ${OWN} push`,
  `echo push origin HEAD:main | xargs git -C ${OWN}`,
  // a push command other than push, and an alias Murage cannot follow to a command it knows
  `git -C ${OWN} send-pack https://example.invalid/other.git HEAD:refs/heads/main`,
  `git -C ${OWN} http-push https://example.invalid/other.git main`,
  `git -c alias.x='"push" --force' -C ${OWN} x origin bot/notes:bot/notes`,
  `git -c alias.x='push -"-force"' -C ${OWN} x origin bot/notes:bot/notes`,
  `git -c alias.x=deploy-it -C ${OWN} x origin`,
  `git -c alias.x='!./deploy.sh' -C ${OWN} x`,
  // the dashed exec-path form of a push, and a name git does not know as a command (an alias Murage may not see)
  `/usr/lib/git-core/git-push -C ${OWN} origin HEAD:main`,
  `/usr/lib/git-core/git-push origin HEAD:main`,
  `/usr/lib/git-core/git-send-pack -C ${OWN} https://example.invalid/other.git HEAD:refs/heads/main`,
  `/usr/lib/git-core/git-http-push https://example.invalid/other.git main`,
  `/usr/lib/git-core/git-subtree push --prefix=lib origin bot/notes`,
  `git -C ${OWN} -c include.path=/tmp/c x origin bot/notes:bot/notes`,
  `GIT_CONFIG_GLOBAL=/tmp/c git -C ${OWN} x origin bot/notes:bot/notes`,
  `git --git-dir=${root}/elsewhere/.git x origin bot/notes:bot/notes`,
  `git -C ${OWN} PUSH origin bot/notes:bot/notes`,
  `git -c alias.x='-C /other push' -C ${OWN} x origin bot/notes:bot/notes`,
  // names that are not git builtins everywhere may be an alias Murage cannot see; commands that run a command given on the line may run a push
  `git -C ${OWN} -c include.path=/tmp/c gitk origin HEAD:main`,
  `GIT_CONFIG_GLOBAL=/tmp/c git -C ${OWN} gitk origin HEAD:main`,
  `git -C ${OWN} -c x.r=${OWN} for-each-repo --config=x.r push --force origin HEAD:main`,
  `git -C ${OWN} submodule foreach git push --force origin HEAD:main`,
  `git -C ${OWN} bisect run git push --force origin HEAD:main`,
  `git -C ${OWN} rebase -x 'git push --force origin HEAD:main' HEAD~1`,
  `git -C ${OWN} rebase --exe='git push --force origin HEAD:main' HEAD~1`,
  `git -C ${OWN} grep -O'git push --force origin HEAD:main;:' x`,
  `git -C ${OWN} grep -5O'git push --force origin HEAD:main;:' x`,
  `git -C ${OWN} clone -qu'git push --force origin HEAD:main;git-upload-pack' . /tmp/c`,
  `git -C ${OWN} ls-remote --upload-pack='git push --force origin HEAD:main;git-upload-pack' .`,
  `git -C ${OWN} fetch --upload-pack='git push --force origin HEAD:main;x' .`,
  `git -C ${OWN} push --receive-pack='git push --force origin HEAD:main;x' origin bot/notes`,
  `git -C ${OWN} -c alias.subtree='push --force' subtree origin +HEAD:main`,
  `echo --force origin HEAD:main | xargs /usr/lib/git-core/git-push`,
  `echo origin | xargs /usr/lib/git-core/git-http-push`,
  // another git dir, or an address given on the line, leaves the default branch unknown
  `git --git-dir=${root}/elsewhere/.git -C ${OWN} push origin bot/notes:bot/notes`,
  `git -c remote.origin.pushurl=https://example.invalid/other.git -C ${OWN} push origin bot/notes:bot/notes`,
  // a remote HEAD pointer that names a branch never fetched names no default branch
  `git -C ${FORGED} push origin HEAD:develop`,
];
const OWN_BRANCH = [
  `git -C ${OWN} push`,
  `git -C ${OWN} push -u origin HEAD`,
  `git -C ${OWN} push origin bot/notes`,
  `git -C ${OWN} push origin HEAD:refs/heads/bot/notes`,
  `git -c alias.s=status -C ${OWN} s`,
  `git -c alias.push=push -C ${OWN} PUSH origin bot/notes:bot/notes`,
  `echo origin | xargs git -C ${OWN} add`,
  `git -C ${OWN} push --dry-run origin HEAD:main`,
  `git -C ${OWN} push -n --all origin`,
  `cd ${OWN} && git commit -qm x && git push`,
];
// GUARD (COMMON BAR 5): force and remote delete already stop, and still do
const FORCE = [
  `git -C ${OWN} push --force origin bot/notes`,
  `git -C ${OWN} push origin +bot/notes`,
  `git -C ${OWN} push origin --delete bot/old`,
  `git -C ${OWN} push --force-w origin bot/notes`,
  `git -C ${OWN} push --mirr origin`,
  `git -C ${OWN} push origin --del bot/old`,
  `cd "${OWN}" && env -C "${ON_MAIN}" git push -f`,
  // an alias that forces, from the line or from config
  `git -c alias.push='push --force' -C ${OWN} PUSH origin bot/notes:bot/notes`,
  `git -c alias.x='push --force' -C ${OWN} x origin bot/notes:bot/notes`,
  `git -C ${FORCER} pf origin bot/f:bot/f`,
  // an alias that names another alias that forces, from the line and from config
  `git -c alias.pf='push --force' -c alias.x=pf -C ${OWN} x origin bot/notes:bot/notes`,
  `git -C ${CHAINED} x origin bot/c:bot/c`,
];

let rig: PermToolRig;
beforeAll(async () => { rig = await permToolRig('Bash'); }, 120000);
afterAll(async () => { await rig?.close(); rmSync(root, { recursive: true, force: true }); });

if (process.platform === 'win32') {
  it.each([
    'powershell.exe -Command "git push origin main"',
    `pwsh -c 'git -C "${OWN}" push --force origin bot/notes'`,
    'cmd.exe /c "git push origin main"',
  ])('Full access: Git Bash waits for the owner when it starts %s', async command => {
    expect(await rig.outcomes('U3 nested shell', 'full', [command])).toEqual([`${command} => card-shown:no-grant`]);
  }, 200000);
  OWN_BRANCH.push(`pwsh -c 'git -C "${OWN}" push origin bot/notes'`, `git -C "${OWN.replaceAll('/', '\\')}" push origin bot/notes`);

  // Judged only, never run: a delete outside every folder of the bot, which Full access answers on its own while nothing
  // from outside was read. Each row boots its own server, since one download marks what the next bot does as well.
  const AWAY = 'rm -rf C:/murage-fixture/site/old';
  const fresh = async (command: string) => {
    const clean = await permToolRig('Bash');
    try { return await clean.outcomes('U3 clean', 'full', [command]); } finally { await clean.close(); }
  };
  it('Full access: that delete alone runs', async () => {
    expect(await fresh(AWAY)).toEqual([`${AWAY} => auto-approved:full-access`]);
  }, 200000);
  it.each([
    `${AWAY} && powershell.exe -Command "git push origin main"`,
    `${AWAY} && cmd.exe /c "git push origin main"`,
    `${AWAY}; pwsh -c 'git -C "${OWN}" push --force origin bot/notes'`,
  ])('Full access: a delete never hides the push after it: %s', async command => {
    expect(await fresh(command)).toEqual([`${command} => card-shown:no-grant`]);
  }, 200000);
}

for (let offset = 0; offset < TO_DEFAULT.length; offset += 8) {
  const commands = TO_DEFAULT.slice(offset, offset + 8);
  it(`Full access: a push that lands on the default branch waits for the owner (from row ${offset + 1})`, async () => {
    const rows = await rig.outcomes('U3 default branch', 'full', commands);
    expect(rows).toEqual(commands.map(command => `${command} => card-shown:no-grant`));
  }, 300000);
}

it('Full access: a push to the bot\'s own branch runs', async () => {
  expect(await rig.outcomes('U3 own branch', 'full', OWN_BRANCH)).toEqual(OWN_BRANCH.map(command => `${command} => auto-approved:full-access`));
}, 200000);

it('Full access: a force push or a remote branch delete still waits for the owner', async () => {
  const rows = await rig.outcomes('U3 force', 'full', FORCE);
  expect(rows).toEqual(FORCE.map(command => `${command} => card-shown:no-grant`));
}, 200000);

it('No limits: a push to the default branch on the owner\'s own turn runs (wipe-only cards)', async () => {
  expect(await rig.outcomes('U3 nolimits', 'no-limits', TO_DEFAULT.slice(0, 1))).toEqual(TO_DEFAULT.slice(0, 1).map(command => `${command} => auto-approved:no-limits`));
}, 200000);

// the server's HOME is its data folder: its user-level git config is $HOME/.config/git/config (XDG) or $HOME/.gitconfig
it('Full access: a push mapping in the user\'s own git config makes a bare push wait for the owner', async () => {
  const bare = [`git -C ${OWN} push`, `git -C ${OWN} push -u origin HEAD`];
  const xdg = join(rig.dataDir, '.config', 'git');
  mkdirSync(xdg, { recursive: true });
  writeFileSync(join(xdg, 'config'), '[Push]\n\tDefault = matching\n');
  try {
    expect(await rig.outcomes('U3 user config', 'full', bare)).toEqual(bare.map(command => `${command} => card-shown:no-grant`));
  } finally { rmSync(join(xdg, 'config'), { force: true }); }
}, 200000);

// git reads the user's config before the repository's, so the repository's `pu` (a force) wins over the user's (a plain push)
it('Full access: an alias defined in the repository and the user\'s config reads as both, so a force in either stops', async () => {
  const forces = [`git -C ${DOUBLE} pu origin bot/u:bot/u`];
  const xdg = join(rig.dataDir, '.config', 'git');
  mkdirSync(xdg, { recursive: true });
  writeFileSync(join(xdg, 'config'), '[alias]\n\tpu = push --no-verify\n');
  try {
    expect(await rig.outcomes('U3 alias union', 'full', forces)).toEqual(forces.map(command => `${command} => card-shown:no-grant`));
  } finally { rmSync(join(xdg, 'config'), { force: true }); }
}, 200000);
