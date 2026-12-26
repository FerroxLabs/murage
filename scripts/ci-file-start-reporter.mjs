// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Prints each test file as it is taken up, before it is even loaded. The default reporter names a file only once it has ended, so a file that stands
// still left a cut CI part with nothing but the name of the file before it (Windows parts 2 and 14 of 1.0.27).
import { relative } from 'node:path';

export default class FileStartReporter {
  onTestModuleQueued(module) { process.stdout.write(`FILE START ${relative(process.cwd(), module.moduleId).replaceAll('\\', '/')}\n`); }
}
