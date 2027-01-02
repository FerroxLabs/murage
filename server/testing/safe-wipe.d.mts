// SPDX-License-Identifier: AGPL-3.0-or-later
import type { SafeWipeOptions } from "../safe-wipe.mjs";

export * from "../safe-wipe.mjs";

/** The path a node:fs delete names, from a string, `file:` URL, URL-like value (fs duck-types any object or function with truthy `{ href, protocol }` and deletes its `pathname`) or Buffer, for the guard's judgement. */
export declare function wipeTargetPath(target: unknown): string;
/** Patch node:fs so every recursive delete in this process runs assertNotProtected. Idempotent; true when it installed. */
export declare function installSafeWipeGuard(options?: SafeWipeOptions): boolean;
