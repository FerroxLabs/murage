// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { assertNotProtected } from "../safe-wipe.mjs";

export * from "../safe-wipe.mjs";

/** Mirror of node:fs's own URL test (internal/url isURL, used by
 * toPathIfFileURL and by fileURLToPath itself):
 *   Boolean(self?.href && self.protocol && self.auth === undefined && self.path === undefined)
 * fs never checks `instanceof URL`, never checks the *type* of the target
 * (getValidatedPath hands the raw argument to toPathIfFileURL with no type
 * gate: a string or Buffer simply has no `href`), and never checks the type
 * of href or protocol, only their truthiness; fileURLToPath then reads
 * hostname and pathname and ignores href entirely. So a cross-realm URL, a
 * hand-rolled { href, protocol, hostname, pathname }, an object whose href
 * is a number, boolean, object or Buffer, and a *function* carrying those
 * properties all reach the real delete, and the test here must be exactly
 * as loose as fs's: a stricter `typeof href === "string"` let the odd-href
 * shapes fall through to "[object Object]" and past the guard (fix round
 * 1), and a stricter `typeof target === "object"` let a function shape
 * fall through to "function decoy() {}" and past the guard (LOCALE1
 * verifier). This is therefore fs's predicate verbatim, with no gate of
 * its own in front of it.
 * @param {unknown} target
 * @returns {target is { href: unknown; protocol: unknown }} */
const isUrlLike = (target) => Boolean(target?.href && target.protocol
  && target.auth === undefined && target.path === undefined);

/**
 * The path a node:fs delete names, as a string, from any of the spellings
 * fs accepts: a `file:` URL or URL-like object, a Buffer, or a string.
 * `String(url)` is "file:///..." (and String(object) is "[object Object]")
 * which resolves to a nonexistent path under the checkout and is judged
 * unprotected, so a URL or a duck-typed one used to walk past the guard
 * (FOLLOW7). The path is taken with fileURLToPath(target) rather than
 * `new URL(target.href)` because fs deletes what the object's hostname and
 * pathname name, not what its href says; and it throws the same
 * ERR_INVALID_FILE_URL_HOST fs would for a shape fs cannot turn into a path,
 * so nothing is deleted in that case either. A URL-like object with a
 * non-file scheme is handed on as String(href): fs then throws its own
 * ERR_INVALID_URL_SCHEME before touching anything.
 * @param {string | URL | Buffer | unknown} target
 * @returns {string}
 */
export function wipeTargetPath(target) {
  if (isUrlLike(target)) return target.protocol === "file:" ? fileURLToPath(target) : String(target.href);
  if (Buffer.isBuffer(target)) return target.toString();
  return String(target);
}

let guardInstalled = false;
/**
 * Patch node:fs so every recursive rm/rmSync/rmdir in this process runs
 * assertNotProtected first. Idempotent. Used by the vitest setup file and the
 * node --test preload so files that were never routed through safeWipeSync
 * still cannot reach a data directory. Named imports see the patch because
 * Node's builtin ESM facades are re-synced after the assignment. The target
 * is judged by the path it names whether it is a string, a `file:` URL, a
 * URL-like object fs would duck-type, or a Buffer (wipeTargetPath).
 * @param {import("./safe-wipe.d.mts").SafeWipeOptions} [options]
 */
export function installSafeWipeGuard(options = {}) {
  if (guardInstalled) return false;
  guardInstalled = true;
  const recursive = (opts) => Boolean(opts && typeof opts === "object" && opts.recursive);
  const originalRmSync = fs.rmSync;
  fs.rmSync = function guardedRmSync(path, opts) {
    if (recursive(opts)) assertNotProtected(wipeTargetPath(path), options);
    return originalRmSync.call(this, path, opts);
  };
  const originalRm = fs.rm;
  fs.rm = function guardedRm(path, opts, callback) {
    if (recursive(opts)) {
      try { assertNotProtected(wipeTargetPath(path), options); }
      catch (error) {
        const cb = typeof opts === "function" ? opts : callback;
        if (typeof cb === "function") { process.nextTick(cb, error); return; }
        throw error;
      }
    }
    return originalRm.call(this, path, opts, callback);
  };
  const originalPromisesRm = fs.promises.rm;
  fs.promises.rm = async function guardedPromisesRm(path, opts) {
    if (recursive(opts)) assertNotProtected(wipeTargetPath(path), options);
    return originalPromisesRm.call(this, path, opts);
  };
  const originalRmdirSync = fs.rmdirSync;
  fs.rmdirSync = function guardedRmdirSync(path, opts) {
    if (recursive(opts)) assertNotProtected(wipeTargetPath(path), options);
    return originalRmdirSync.call(this, path, opts);
  };
  syncBuiltinESMExports();
  return true;
}
