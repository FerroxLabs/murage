// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Type-checks one part of a program's files. tsc always checks every file it loads,
// so a program with one entrypoint cannot be made smaller by moving roots. Each part
// loads the whole program with the same options; the parts together check every file.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';

const [typescript, config, base, part, parts] = process.argv.slice(2);
const ts = createRequire(import.meta.url)(typescript);
const parsed = ts.getParsedCommandLineOfConfigFile(resolve(config), { noEmit: true, noCheck: false }, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
});
const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, projectReferences: parsed.projectReferences, configFileParsingDiagnostics: ts.getConfigFileParsingDiagnostics(parsed) });
// The same order as tsc: a syntax or option error is reported before any type is checked.
const found = [...program.getConfigFileParsingDiagnostics(), ...program.getSyntacticDiagnostics()];
if (!found.length) found.push(...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics());
if (!found.length) {
  for (const file of program.getSourceFiles()) {
    const hash = createHash('sha256').update(relative(base, file.fileName).replaceAll('\\', '/')).digest().readUInt32BE();
    if (hash % Number(parts) !== Number(part)) continue;
    found.push(...program.getSemanticDiagnostics(file));
    console.log(file.fileName);
  }
}
for (const diagnostic of ts.sortAndDeduplicateDiagnostics(found)) {
  process.stdout.write(ts.formatDiagnostic(diagnostic, { getCurrentDirectory: () => process.cwd(), getCanonicalFileName: name => name, getNewLine: () => '\n' }));
}
if (found.length) process.exitCode = 2;
