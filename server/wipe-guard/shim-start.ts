// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// How the exec-time wipe shim is started on a Mac. There /bin/sh is a small program that starts /bin/bash (3.2) in POSIX
// mode, and that second start is 2 to 3 ms of every guarded command (measured on three Macs). The installed copy names
// that same bash in that same mode itself. bash reads neither BASH_ENV nor ENV for a script in POSIX mode, however it
// was asked for. Every other system, and a Mac without that bash, keeps the shipped first line.
import { accessSync, constants } from "node:fs";

const SHIPPED = "#!/bin/sh\n", MAC_BASH = "/bin/bash";
const runnable = (file: string): boolean => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };

/** The text of one shim program as installed on this machine. A file that does not start as shipped is left alone. */
export function wipeShimStart(text: string, platform: NodeJS.Platform = process.platform, bash: string = MAC_BASH): string {
  if (platform !== "darwin" || !text.startsWith(SHIPPED) || !runnable(bash)) return text;
  return `#!${bash} --posix\n${text.slice(SHIPPED.length)}`;
}
