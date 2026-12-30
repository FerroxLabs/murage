// 1.0.26 q1026-exportsecrets: the one filter every package export passes
// through before anything is written for the owner to share. Known key and
// sign-in files never leave a skill folder, and every text that does leave has
// its secret-shaped values removed. There is no "review and export anyway"
// path for a secret: what is kept has already been cleaned.
import { boundEmailAddress, scrubEmailAddress } from "./email/export-scrub.ts";
import { MAX_SCAN_FILE_BYTES, redactSecrets } from "./bot-package-scan.ts";

/** Key, certificate and sign-in files, the one list every copy out of a skill
 * folder uses (export here; Bring my bots imports it when q1027-bringbots folds
 * this lane): any dotfile or dot folder (.env, .netrc, .pgpass, .npmrc,
 * .git-credentials, .docker/config.json, .aws/credentials, .config/gh/hosts.yml,
 * .secrets), key and certificate files and sign-in stores on any path segment,
 * and a last segment whose name stem reads like a sign-in store with any
 * extension (client_secret.json, _netrc). A matching file is left out whole: it
 * is never read, parsed or cleaned (MAIN-RULING heartbeat 07:14 (1)). */
export const SECRET_EXPORT_FILE = /(?:^|\/)(?:\.[^/]*|id_[^/]*|[^/]*\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore|kdbx?|gpg|env)|(?:credentials?|tokens?|oauth|auth|secrets?|cookies?)[^/]*\.(?:json|ya?ml|toml|txt|ini)|node_modules|__pycache__)(?:\/|$)|(?:^|\/)(?:[^/]*[_-])?(?:credentials?|tokens?|oauth[^/.]*|auth|secrets?|cookies?|passwords?|api[_-]?keys?|netrc|pgpass|npmrc|git-credentials|id_(?:rsa|dsa|ecdsa|ed25519))(?:\.[^/]*)?$/i;

/** True for a skill file that is never exported. `path` is relative to the
 * skill folder or the package root; both work. */
export function isSecretExportFile(path: string): boolean {
  return SECRET_EXPORT_FILE.test(path);
}

// What the package scan's own rules do not mask. Each rule is linear: no
// lookbehind, no lookahead, every repetition bounded (`\\{0,8}` reads through
// JSON escapes, {\"refresh_token\":\"...\"} inside a JSON string).
const QUOTE = String.raw`(?:\\{0,8}["'])?`;
// NAME_API_KEY=..., password: ..., "refresh_token":"...": a value of 16+ characters with a digit in its first 64,
// running to the end of its run. Labels are found on their own and never consumed by a value, so a name nested in
// any value (key=1password= ..., key=1aaaaaaaaaaaaaaaapassword="...") still has its value removed (ASTRA :15662).
const NAME_LABEL = new RegExp(String.raw`(?:key|token|secret|password|passwd)${QUOTE}[ \t]{0,20}[:=][ \t]{0,20}${QUOTE}`, "gi");
// A folder on this computer names its owner and means nothing elsewhere.
const LOCAL_FOLDERS = [/(^|[^A-Za-z0-9_.~-])\/(?:Users|home|root|Volumes)\/[^\s"'<>\\]{1,240}/g, /(^|[^A-Za-z0-9])[A-Za-z]:\\{1,2}[^\s"'<>]{1,240}/g];

// A private key block goes whole, header through footer, whatever the key type
// and however its lines are written (raw newlines or JSON "\\n"). The package
// scan blocks only on the header, so masking the header alone would let the
// key body ship. A header with no footer takes the rest of the text with it.
const PEM_LABEL = "[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?";
const PEM_BLOCK = new RegExp(`-----BEGIN ${PEM_LABEL}-----(?:[\\s\\S]*?-----END ${PEM_LABEL}-----|[\\s\\S]*)`, "g");

// Linear: one backward pass gives each position its run end and next digit in the run; each label (bounded
// length) is tried once; the value spans are merged in order.
const breaksRun = (code: number) => code <= 32 || code === 34 || code === 39 || code === 60 || code === 62 || code === 92 || (code > 127 && /\s/.test(String.fromCharCode(code)));
function removeNamedValues(text: string): string {
  const runEnd = new Int32Array(text.length + 1).fill(text.length), nextDigit = new Int32Array(text.length + 1).fill(text.length);
  for (let i = text.length - 1; i >= 0; i--) {
    const code = text.charCodeAt(i);
    if (breaksRun(code)) { runEnd[i] = i; nextDigit[i] = i; continue; }
    runEnd[i] = runEnd[i + 1]; nextDigit[i] = code >= 48 && code <= 57 ? i : nextDigit[i + 1];
  }
  let out = "", from = 0; // text before `from` is in `out` already (kept or removed)
  NAME_LABEL.lastIndex = 0;
  for (let label: RegExpExecArray | null; (label = NAME_LABEL.exec(text));) {
    const value = label.index + label[0].length, end = runEnd[value], digit = nextDigit[value];
    NAME_LABEL.lastIndex = label.index + 1;
    if (end - value < 16 || digit >= end || digit - value > 63) continue;
    // A label inside a removed value shares its run, so its value is already gone; one after it starts a new span.
    if (value >= from) { out += `${text.slice(from, value)}[removed]`; from = end; }
  }
  return out ? out + text.slice(from) : text;
}

/** Whole private key blocks, then named values, then the package scan's block
 * rules (what it would refuse, including the app's provider key list), then
 * local folders. Named values go before the scan rules: a scan rule's span can
 * swallow a nested name (api_key":"1...token\":\"...) and leave its value. */
export function redactExportText(text: string): string {
  let out = redactSecrets(removeNamedValues(text.replace(PEM_BLOCK, "[removed]")));
  for (const pattern of LOCAL_FOLDERS) out = out.replace(pattern, "$1[local folder]");
  return out;
}

/** Text files come back cleaned; bytes that are not UTF-8 text are returned
 * as they are, for the package scan to refuse as binary content. */
export function redactExportBytes(bytes: Buffer): Buffer {
  if (bytes.length > MAX_SCAN_FILE_BYTES) return bytes; // the scan refuses it unread (file-too-large-to-scan)
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return bytes; }
  if (text.includes("\0")) return bytes;
  const out = redactExportText(text);
  return out === text ? bytes : Buffer.from(out, "utf8");
}

/** Every string leaf of a plain JSON value, cleaned. */
export function redactExportStrings<T>(value: T, botIds: string[]): T {
  const addresses = new Set(botIds.map(boundEmailAddress));
  function clean(item: unknown): unknown {
    if (typeof item === "string") {
      let text = item;
      for (const address of addresses) text = scrubEmailAddress(text, address);
      return redactExportText(text);
    }
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, clean(child)]));
    return item;
  }
  return clean(value) as T;
}
