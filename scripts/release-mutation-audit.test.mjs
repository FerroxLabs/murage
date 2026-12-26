// SPDX-License-Identifier: AGPL-3.0-or-later
import ts from 'typescript';
import { expect, it } from 'vitest';
import { auditReleaseMutations } from './release-mutation-audit.mjs';
import { interpreterFileInvocations } from './release-interpreter-invocations.mjs';

// Feed executable JavaScript directly to the real parser. These are inert
// strings; none of the represented HTTP calls is executed.
it.each(['\n', '\r\n', '\r', '\u2028', '\u2029'])('audits a release URL continued over %j', newline => {
  const file = 'continued.mjs';
  const source = 'fetch("https://api.github.com/repos/o/r/rele' + '\\' + newline + 'ases", {method: "POST"});';
  const result = auditReleaseMutations(process.cwd(), new Map([[file, source]]), [file], {releaseGetOnly: true});
  expect(result.errors).toEqual([expect.objectContaining({file, form: 'REST mutation'})]);
});

it('keeps continued GET release reads valid', () => {
  const file = 'continued.mjs';
  const source = 'fetch("https://api.github.com/repos/o/r/rele' + '\\\n' + 'ases", {method: "GET"});';
  expect(auditReleaseMutations(process.cwd(), new Map([[file, source]]), [file], {releaseGetOnly: true}).errors).toEqual([]);
});
// The search skips the parser for a source with no call on a string literal, and keeps its answers by the source's digest.
it.each([
  ['directly', 'execFileSync("bash", ["x.sh"])'],
  ['after comments', 'execFileSync /* a */ ( /* b */ // c\n "bash", ["x.sh"])'],
  ['after a line comment ended by another line break', 'run(// c\u2028"bash", ["x.sh"])'],
  ['in backticks', 'execFileSync(`bash`, [`x.sh`])'],
  ['behind type arguments', 'spawn<string>("bash", ["x.sh"])'],
  ['in an optional call', "run?.('bash', ['x.sh'])"],
  ['in an optional call with a comment', 'run?. /* a */ ("bash", ["x.sh"])'],
  ['in an optional call with a line comment', 'run?. // a\n ("bash", ["x.sh"])'],
  ['after a line comment before the bracket', 'run // a\u2028 ("bash", ["x.sh"])'],
])('a release script started %s is found, also when asked again', (_name, source) => {
  const tree = () => ts.createSourceFile('entry.ts', source, ts.ScriptTarget.Latest, true);
  for (let i = 0; i < 2; i++) expect(interpreterFileInvocations(source, true, tree, '.ts')).toEqual([{target: 'x.sh', javascript: false}]);
});
it('a long row of slashes or comments after a call name does not stall the search', () => {
  for (const row of ['/'.repeat(400), '/**/'.repeat(400)]) {
    const source = `run(${row}\n bash);\nrun ${row}\n bash;`, start = performance.now();
    expect(interpreterFileInvocations(source, true)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2_000);
  }
});
it('one text read as a script and as a shell line keeps two answers', () => {
  const source = 'run("node a.mjs")\nbash x.sh';
  for (let i = 0; i < 2; i++) {
    expect(interpreterFileInvocations(source, true)).toEqual([{target: 'a.mjs', javascript: true}]);
    expect(interpreterFileInvocations(source, false)).toContainEqual({target: 'x.sh', javascript: false});
  }
});
it.each([['.mjs', '.ts'], ['.ts', '.mjs']])('a call that only TypeScript knows is found in a .ts file, with the same text in both kinds (%s first)', (...kinds) => {
  const source = `spawn<string>("bash", ["evidence/${kinds[0].slice(1)}-first.log"]);`, target = `evidence/${kinds[0].slice(1)}-first.log`;
  const found = Object.fromEntries(kinds.map(kind => {
    const files = new Map([[`entry${kind}`, source], [target, 'gh release create v1']]);
    return [kind, auditReleaseMutations(process.cwd(), files, [...files.keys()]).errors.map(error => error.file)];
  }));
  expect(found).toEqual({'.ts': [target], '.mjs': []});
});
