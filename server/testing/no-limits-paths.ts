// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { protectedReferent } from './no-limits-a4-fixture.ts';

// The resolver publishes slash paths, including drive-qualified Windows names.
export const fixturePath = (...parts: string[]) => join(...parts).split(sep).join('/');
export const scratch = (prefix: string) => fixturePath(mkdtempSync(join(tmpdir(), prefix)));
export const systemFile = fixturePath(protectedReferent());
export const systemDir = fixturePath(dirname(systemFile));
export const physicalDir = fixturePath(realpathSync.native(systemDir));

// Approval fingerprints name the native physical directory, including the drive.
export const firstSystemRoot = process.platform === 'win32' ? realpathSync.native(process.env.SystemRoot ?? 'C:\\Windows') : realpathSync('/etc');
