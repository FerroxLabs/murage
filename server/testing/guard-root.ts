// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolve, sep } from 'node:path';

export const guardRoot = (path: string) => resolve(path).replaceAll(sep, '/');
