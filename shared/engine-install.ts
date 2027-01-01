// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EngineInstall } from "../server/contracts.ts";

/** Mixed installers keep their Node requirement on the npm route only. */
export function installNeedsNode(install: EngineInstall | undefined, command: string | null | undefined): boolean {
  return install?.needsNode === true && command?.startsWith("npm ") === true;
}

/** Only this release is known to finish a fresh OpenCode turn without an answer. */
export function openCodeEmptyTurnUpdate(version: string | null | undefined): boolean {
  return version === "1.15.11" || version === "v1.15.11";
}
