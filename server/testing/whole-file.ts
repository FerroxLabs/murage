// SPDX-License-Identifier: AGPL-3.0-or-later
// A file another process polls for (a fixture's command to its server) must never be seen half made. A plain writeFileSync creates it empty and
// fills it a moment later; on a busy computer the server's 20 ms look lands in between, JSON.parse("") throws inside its timer and the server exits.
import { renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Write `text` beside `file` under a name no fixture polls for, then rename it into place: a reader sees no file or the whole of it. */
export function writeWhole(file: string, text: string): void {
  const part = join(dirname(file), `.part-${basename(file)}`);
  writeFileSync(part, text);
  renameSync(part, file);
}
