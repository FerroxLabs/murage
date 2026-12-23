// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EngineInstall } from "../server/contracts.ts";

/** Mixed installers keep their Node requirement on the npm route only. */
export function installNeedsNode(install: EngineInstall | undefined, command: string | null | undefined): boolean {
  return install?.needsNode === true && command?.startsWith("npm ") === true;
}
