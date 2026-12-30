// Adapted from OpenMausBot (Apache-2.0, see NOTICE).
// Keeping secrets out of text that crosses a trust boundary: the native
// protocol log, tool titles, activity chips. The log keeps the shape (the
// name, the length) and loses the values.

import { KEY_PREFIXES } from "./provider-secret-mask.mjs";
import { maskFinancialIdentifiers } from "./financial-ids.ts";
import { isExactMarker, maskSecretLabelsToEnd, scan, SECRET_SCAN_BUDGET, type ScanCharge, type SecretScanResult, type SecretSpan } from "./md-secret-label.mjs";
import { basicSpans, basicStage, tracked, runStages, maskVendorLast, replaceTracked, type EditCollector, type TrackedRule } from "./basic-auth-mask.ts";

export { KEY_PREFIXES, maskFinancialIdentifiers };

const REDACTION_MARKER = /^«redacted \d+ chars»$/;

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const textMarker = (length: number) => `«redacted ${length} chars»`;
export const mask = (value: string) => REDACTION_MARKER.test(value) ? value : textMarker(value.length);

const SECRET_KEY_PARTS = ["token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "auth_token", "cookie", "passphrase"];

/** Include prefixed names such as API_KEY, while keeping ordinary words such as keyboard. */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "pin" || lower === "pwd" || ["workspacekey", "fileworkspacekey", "ambientworkspacekey"].includes(lower)
    || SECRET_KEY_PARTS.some(part => lower.includes(part)) || /(^|[_.-])keys?$/.test(lower);
}

// ── content-shaped secrets ────────────────────────────────────────────
// What a bot's own reply, a tool title, or a permission card can carry —
// and, since the rebuild replays activity into every handed-over context,
// what would otherwise become permanent. High precision on purpose: a
// generic "long hex/base64" heuristic would rewrite real code in the
// transcript, so only shapes that are unmistakably credentials match.

/** A JSON Web Token: three base64url segments, the first beginning `eyJ`.
 * Anchored at the start of a run of segment characters; the lookahead asks
 * once per run whether it is followed by two more segments of at least eight
 * characters; the lazy group then walks to the first `\b`+`eyJ` inside the
 * run, exactly where the original `\beyJ…` started. */
const JWT =
  /(?<!:\/\/)(?<!@)(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)([A-Za-z0-9_-]*?)\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/g;
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** A bearer-looking token on its own (`Bearer abc…`), for screens that refuse
 * rather than mask (server/mcp-bot-add.ts). Same shape as BEARER. */
export const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i;
/** A PEM private-key block: the header, everything up to the FIRST footer,
 * the footer. The original `(-----BEGIN …)([\s\S]*?)(-----END …)` scanned
 * from every header to the end of the text when no footer followed, so n
 * headers cost n passes over the text. `redactPemBlocks` below does what
 * that regex did, in one pass: find the next header, find the first footer
 * after it, mask what lies between, continue after the footer — and stop at
 * the first header with no footer, because no later header can have one. */
const PEM_OPEN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
/** A PEM private-key header anywhere, for screens that refuse rather than mask. */
export const PEM_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_CLOSE = /-----END [A-Z ]*PRIVATE KEY-----/g;
function redactPemBlocks(text: string, edits?: EditCollector): string {
  let out = "";
  let pos = 0;
  for (;;) {
    PEM_OPEN.lastIndex = pos;
    const open = PEM_OPEN.exec(text);
    if (!open) break;
    const bodyAt = open.index + open[0].length;
    PEM_CLOSE.lastIndex = bodyAt;
    const close = PEM_CLOSE.exec(text);
    if (!close) break;
    const replacement = `${open[0]}\n${mask(text.slice(bodyAt, close.index).trim())}\n${close[0]}`;
    edits?.({ start: open.index, end: close.index + close[0].length, length: replacement.length });
    out += text.slice(pos, open.index) + replacement;
    pos = close.index + close[0].length;
  }
  return out + text.slice(pos);
}
// Match secret names without restarting at each boundary inside a long name.
const NAME = String.raw`(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?`;
const KEY_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])(?:(?=[A-Za-z0-9_-]*_${NAME}["']?\s*[=:]\s*(["']?)[A-Za-z0-9._~+/=-]{8,}\1)([A-Za-z0-9_-]*?)\b([A-Za-z0-9_-]*_${NAME})|([A-Za-z0-9_-]*?)\b(${NAME}))(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\7`,
  "gi",
);

// Query names warrant masking short values. Keep purely numeric parameters such as max_tokens.
const QUERY_KEY = /([?&](?:[A-Za-z0-9_-]*[_-])?(?:keys?|tokens?)=)([A-Za-z0-9._~+/=-]+)/gi;
/** Narrowing 3 above: a bare number is not a credential. */
const NUMERIC_VALUE = /^\d+$/;

// Mask whole values before prefix rules can split them. Bearer and JWT rules also precede prefix matches.
const labelValueRules: readonly (readonly [string, TrackedRule])[] = [
  ["KEY_VALUE", (text, edits) => replaceTracked(text,
    KEY_VALUE,
    (_m, _q: string, leadA: string | undefined, keyA: string | undefined, leadB: string | undefined, keyB: string | undefined, sep: string, quote: string, value: string) =>
      `${leadA ?? leadB}${keyA ?? keyB}${sep}${quote}${mask(value)}${quote}`, edits,
  )],
  ["QUERY_KEY", (text, edits) => replaceTracked(text, QUERY_KEY, (match: string, lead: string, value: string) => (NUMERIC_VALUE.test(value) ? match : `${lead}${mask(value)}`), edits)],
];
export const TEXT_RULES: readonly (readonly [string, TrackedRule])[] = [
  ["PEM_BLOCK", redactPemBlocks],
  ["BEARER", (text, edits) => replaceTracked(text, BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`, edits)],
  ...labelValueRules,
  ["JWT", (text, edits) => replaceTracked(text, JWT, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`, edits)],
  ...KEY_PREFIXES.map((re, index) => [`KEY_PREFIXES[${index}]`, (text: string, edits?: EditCollector) => replaceTracked(text, re, (m) => mask(m), edits)] as const),
  // Bank, card, account and personal id numbers keep their shape and lose
  // their digits, byte for byte (shared/financial-ids.ts). Last, so a secret
  // rule above sees the text as typed.
  ["FINANCIAL_ID", (text, edits) => {
    const shown = keepDecimalNumbers(text, maskFinancialIdentifiers(text));
    if (!edits || shown === text) return shown;
    for (let at = 0; at < text.length;) {
      if (text[at] === shown[at]) { at++; continue; }
      const start = at++; while (at < text.length && text[at] !== shown[at]) at++;
      edits({ start, end: at, length: at - start });
    }
    return shown;
  }],
];


/** A decimal number is not a card. The card rule reads any 13 to 19 digit
 * Luhn-valid run "wherever it stands" and takes a dot as a group separator, so
 * about one float in ten with a long fraction (a search score such as
 * `4.718623638153076` in a tool's JSON result) was masked as a card, and that
 * one hit latched the whole turn for its audience. Kept as typed: a digit run
 * that is exactly ONE decimal literal (one to three digits, one dot, ten to
 * eighteen digits; no digit, letter, `_` or further group joined on either
 * side) and that the rules mask standing alone, i.e. with no context word. A
 * card in any real grouping (three or more groups, spaces, dashes, a four
 * digit first group) and every number beside a bank or id word stay masked. */
const DECIMAL_LITERAL = /(?<![A-Za-z0-9_])(?<!\d[ \t.\/-]{1,2})\d{1,3}\.\d{10,18}(?![A-Za-z0-9_])(?![ \t.\/-]{1,2}\d)/g;
function keepDecimalNumbers(text: string, shown: string): string {
  if (shown === text) return shown;
  let out = shown;
  for (const m of text.matchAll(DECIMAL_LITERAL)) {
    const start = m.index, end = start + m[0].length;
    if (shown.slice(start, end) === m[0]) continue;
    // Only the context-free hit: the literal alone masks the same way.
    if (maskFinancialIdentifiers(m[0]) !== shown.slice(start, end)) continue;
    out = out.slice(0, start) + m[0] + out.slice(end);
  }
  return out;
}

const USER_TEXT_WORK = 1_048_576;
/** MAIN-RULING cause22-no-transport-caps (1.0.21): a reply of any size is redacted and shown, never swapped whole for
 * the marker because it is long. Ordinary text costs about 3 work units a character; the allowance per character keeps
 * the scan linear in the text, so only work out of proportion to the text (not its size) still fails closed. */
const USER_TEXT_WORK_PER_CHAR = 64;
type TextScanResult = ReturnType<typeof scan>;
/** A long text is scanned whole now (no size cap), and one owner line reaches this pass from several sinks in the same turn (row
 * store, transcript, search, the engine's copy). The scan is a pure function of the text, so the last few long results are reused:
 * the same answer, without re-paying a linear scan per sink that pushed a 900 KB steer past its 4 s acknowledgement window. */
const USER_SCAN_MEMO_MIN = 65_536, USER_SCAN_MEMO_ENTRIES = 4, USER_SCAN_MEMO_CHARS = 16 * 1_048_576;
const userScanMemo = new Map<string, TextScanResult>();
function redactUserLabels(text: string): TextScanResult {
  const memo = text.length >= USER_SCAN_MEMO_MIN && text.length <= USER_SCAN_MEMO_CHARS;
  if (memo) {
    const hit = userScanMemo.get(text);
    if (hit) { userScanMemo.delete(text); userScanMemo.set(text, hit); return hit; }
  }
  let result: TextScanResult;
  try { result = scan(text, { mode: "user", providers: false, budget: USER_TEXT_WORK, perChar: USER_TEXT_WORK_PER_CHAR }); }
  catch { return { text: "«redacted»", detected: true, exhausted: true, candidates: [], spans: [], workUnits: USER_TEXT_WORK }; }
  if (memo) {
    userScanMemo.set(text, Object.freeze(result));
    let chars = 0; for (const key of userScanMemo.keys()) chars += key.length;
    for (const key of userScanMemo.keys()) {
      if (userScanMemo.size <= USER_SCAN_MEMO_ENTRIES && chars <= USER_SCAN_MEMO_CHARS) break;
      userScanMemo.delete(key); chars -= key.length;
    }
  }
  return result;
}
/** Forward the shared scanner's original spans through subsequent Basic masking. */
const trackedUserLabels: TrackedRule = (text, edits) => {
  const result = redactUserLabels(text);
  if (result.exhausted) {
    edits?.({ start: 0, end: text.length, length: result.text.length });
    return result.text;
  }
  for (const span of result.spans ?? []) {
    const detail = span as typeof span & { wrapped?: boolean; pem?: boolean };
    const rest = text.slice(span.from, span.to);
    if ((detail.wrapped || detail.pem) && isExactMarker(rest.trim())) continue;
    const length = detail.pem ? 2 + `«redacted ${rest.trim().length} chars»`.length
      : (detail.wrapped ? 1 : 0) + `«redacted ${rest.length} chars»`.length;
    edits?.({ start: span.from, end: span.to, length });
  }
  return result.text;
};

/** q1026-redactbuild (DESIGN-REDACT-SIMPLE-1025 r1 rule G, MAIN-RULING q1025-redactsimple S3: floor 32): a generic random token is
 * ONE unbroken run of 32 or more letters and digits holding a lowercase letter, an uppercase letter and a digit. The whole run of
 * `[A-Za-z0-9+/_-]` around it, with its `=` padding, is masked, so a base64 token is never left half shown (a `NAME=` before it is
 * kept: `=` is padding only at the end). Read run by run, so the pass is linear. */
const GENERIC_FLOOR = 32;
const GENERIC_RUN = /[A-Za-z0-9+/_-]+={0,2}/g;
const GENERIC_CORE = /[A-Za-z0-9]+/g;
function genericToken(run: string): boolean {
  if (run.length < GENERIC_FLOOR) return false;
  for (const core of run.match(GENERIC_CORE) ?? []) {
    if (core.length >= GENERIC_FLOOR && /[a-z]/.test(core) && /[A-Z]/.test(core) && /\d/.test(core)) return true;
  }
  return false;
}
const genericRule: TrackedRule = (text, edits) => replaceTracked(text, GENERIC_RUN, (run: string) => (genericToken(run) ? mask(run) : run), edits);

const VALUE_SHAPE_RULES: TrackedRule[] = TEXT_RULES.filter(([name]) =>
  name === "PEM_BLOCK" || name === "BEARER" || name === "JWT" || name.startsWith("KEY_PREFIXES[")).map(([, rule]) => rule);
const CREDENTIAL_SHAPE_STAGES = [basicStage(VALUE_SHAPE_RULES, textMarker)];

export function redactCredentialShapesInText(text: string): string {
  return redactText(text, "credential");
}

/** The owner's view masks these value shapes on top of the 1.0.25 owner zone (q1026-redactbuild G kept, MAIN-RULING :20658): PEM,
 * Bearer, JWT, vendor keys, a URL password, a generic random token. */
const OWNER_SHAPE_STAGES = [basicStage([...VALUE_SHAPE_RULES, (text, edits) => urlUserinfo(text, edits), genericRule], textMarker)];
/** The owner's own chat masks this text in place for its own shape (the recorder's owner grade, the owner repeat mask). */
export function ownerValueShapeIn(text: string): boolean {
  return maskVendorLast(text, OWNER_SHAPE_STAGES, textMarker) !== text;
}

export const LABEL_FLOOR = 16;
const VALUE_PUNCTUATION = "`'\")]}>.,;:!?";
// trailing value punctuation is trimmed by one backward walk (an unanchored `[...]+$` retries from every start of a long run: quadratic)
const trimmed = (token: string) => {
  let end = token.length;
  while (end > 0 && VALUE_PUNCTUATION.includes(token[end - 1]!)) end--;
  return token.slice(0, end);
};
const MUST_MASK_LABEL = /(?:^|[ _-])(?:password|passcode|passphrase|passwd|pwd|pin|secret|private[ _-]?key)s?$/i;
const EXTRA_STRICT_LABEL = /(?:^|[ _-])(?:passphrase|passcode|pwd|pin)s?$/i;
const OWNED_LABEL = /\b(?:your|my|our|the)(?:[ \t]+[A-Za-z0-9_-]+){0,2}[ \t]+$/i;
/** MAIN-RULING 2026-12-01T12:28:48Z (answers QUESTION :11945, B narrowed): on the owner's stored-history reads a value under one of
 * these labels is masked at ANY length (no LABEL_FLOOR); `code` and `id` keep the floor, so a short code stays readable. */
const HISTORY_ANY_LENGTH_LABEL = /(?:^|[ _-])(?:api[ _-]?key|apikey|token|secret|password|bearer)s?$/i;
const GRADED_LABEL = /(?:^|[ _-])(?:api[ _-]?key|key|token|code|id|authorization|access[ _-]?key)s?$/i;
const splitCamelCase = (label: string) => label.replace(/([a-z\d])([A-Z])/g, "$1 $2");
export const ownerZoneMustMask = (label: string) => MUST_MASK_LABEL.test(splitCamelCase(label));
// `^([*_~]+)(.+?)\1$` in one pass (the regex retried every split of a long leading run: cubic). The regex takes the longest leading
// emphasis run k that the token also ends with, leaving at least one character inside: the longest prefix of the token's first
// `max` characters that is a suffix of its last `max` characters (KMP failure function, linear).
function pairedEmphasis(token: string): string | undefined {
  let lead = 0;
  while (lead < token.length && "*_~".includes(token[lead]!)) lead++;
  const max = Math.min(lead, (token.length - 1) >> 1);
  if (max < 1) return undefined;
  const head = token.slice(0, max), fail = [0];
  for (let i = 1, k = 0; i < max; i++) { while (k && head[i] !== head[k]) k = fail[k - 1]!; if (head[i] === head[k]) k++; fail[i] = k; }
  let k = 0;
  for (let i = token.length - max; i < token.length; i++) { while (k && token[i] !== head[k]) k = fail[k - 1]!; if (token[i] === head[k]) k++; }
  return k ? token.slice(k, token.length - k) : undefined;
}
export function ownerZoneValue(value: string): string {
  const bare = trimmed(value.trim().replace(/^[*_~]+(?=\s)/, "").trim().replace(/^[`'"([{<]+/, ""));
  const token = bare.split(/\s/, 1)[0] ?? "";
  return pairedEmphasis(token) ?? trimmed(token);
}

function credentialShapeIn(value: string): boolean {
  return maskVendorLast(value, CREDENTIAL_SHAPE_STAGES, textMarker) !== value;
}

export function ownerZoneGrade(value: string): boolean {
  return ownerZoneValue(value).length >= LABEL_FLOOR || credentialShapeIn(value);
}

const OWNER_LABEL = /(?<![\p{L}\p{N}_-])(?=_*[\p{L}\p{N}-]|_+[ \t]+(?:key|token))((?=([\p{L}\p{N}_-]+))\2(?:[ \t]+(?:key|token))?)[*_~`"']*[ \t]*[=:]/giu;
const GRADE_WINDOW = 512;
const OWNER_TOKEN = /[^\s"'`,;:()[\]{}<>]+/y;
const OWNER_HEAD = /[^\s"'`,;:()[\]{}<>]{1,512}/y; // OWNER_TOKEN's first GRADE_WINDOW characters
const CLOSERS: Readonly<Record<string, string>> = { "`": "`", "'": "'", '"': '"', "(": ")", "[": "]", "{": "}", "<": ">", "«": "»" };

const KEY_LIKE = /^[A-Za-z0-9+/_-]{16,}={0,2}$/;
const SENTENCE_END = /[.,;:!?)\]}]$/;
/** MAIN-RULING ownermask 2026-11-27 (H1 + H2): an undelimited value under a must-mask label is its whole phrase up to the punctuation
 * after it, a bracket or a dash, or the end of the segment (no word list ends it: nothing tells a passphrase's word from a sentence's,
 * so it fails closed). A key-like first token (or a credential shape) is the whole value: the words after a real key are kept. */
function phraseEnd(line: string): number {
  const words = [...line.matchAll(/\S+/g)];
  if (!words.length) return 0;
  const first = trimmed(words[0]![0]);
  if ((KEY_LIKE.test(first) && /[A-Za-z]/.test(first) && /\d/.test(first)) || credentialShapeIn(first)) return words[0]!.index! + first.length;
  let last = 0;
  while (last + 1 < words.length && !SENTENCE_END.test(words[last]![0]) && /^[\p{L}\p{N}]/u.test(words[last + 1]![0])) last++;
  return words[last]!.index! + words[last]![0].length;
}

const LIMIT_LABEL = /(?:^|[ _-])(?:password|passcode|passphrase|passwd|pwd|pin|secret|private[ _-]?key|api[ _-]?key|apikey|token|authorization|auth[ _-]?token|access[ _-]?key)s?$/i;
const LABEL_QUALIFIER = /^(?:api|access|auth|private|secret)$/i;
/** Where a label's NAME starts inside its match: a first word that is no part of the name (`and token =`) is a word of the text before it. */
function limitOffset(name: string): number {
  const gap = /[ \t]+/.exec(name);
  return gap && !LABEL_QUALIFIER.test(name.slice(0, gap.index)) && /^(?:key|token)$/i.test(name.slice(gap.index + gap[0].length)) ? gap.index + gap[0].length : 0;
}
const CODE_TOKEN = /^[`'"([{<*_~]*([\s\S]*?)[`'")\]}>.,;:!?*_~]*$/;
/** A value delimited by inline code under a label that is not a must-mask one: masked whole only when it is key material (a credential
 * shape, a token of 16+ own characters, or the joined tokens as one key). */
function codeKeyLike(code: string): boolean {
  if (credentialShapeIn(code)) return true;
  const tokens = code.split(/\s+/).filter(Boolean);
  return tokens.some(token => (CODE_TOKEN.exec(token)?.[1] ?? token).length >= LABEL_FLOOR)
    || (/^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(tokens.join("")) && /[A-Za-z]/.test(tokens.join("")) && /\d/.test(tokens.join("")));
}

/** Owner labels use value extents. Wrapped strict regions never substitute for a value. */
function ownerLabelValues(text: string, edits?: EditCollector, mode: "owner" | "history" | "mandatory" | "strict" = "owner"): string {
  const ownerMode = mode === "owner" || mode === "history";
  if (!/[:=]/.test(text) || (!ownerMode && !/passphrase|passcode|pin|password|passwd|pwd|secret|private[ _-]?key/i.test(text))) return text;
  const labels = [...text.matchAll(OWNER_LABEL)];
  const parts: string[] = [];
  const nextCloser = new Map<string, number>();
  // backticks on the label's own line before it: an odd count means the label stands inside inline code
  // q1025-int OPUS c28a303ea5 High: the next newline and next backtick at or after `ticked` are found once and kept until `ticked` passes
  // them (as eol is), so a long line of labels with no newline or backtick after them is searched once, not once per label
  let copied = 0, eol = -1, ticks = 0, ticked = 0, nextNewline = -1, nextTick = -1;
  const nextAt = (char: string, at: number) => { const found = text.indexOf(char, at); return found === -1 ? text.length : found; };
  // q1025-int r1redact High (OPUS/FABLE 8bd63d308c, Astra f1f8a211b2): a whitespace-free run of K graded labels (`?id=1&id=2&...`, `|id=..`, `/code=N`) gave
  // each label the whole rest of the run as its token, graded it and moved on unmasked, so K labels cost K x the run. The next secret
  // label is found once; a token is read and graded on its first GRADE_WINDOW characters (a key-like or credential-shaped head
  // masks the whole token, as before); only a masked value is read to its end. Inside an inline-code span the code is graded on its
  // first GRADE_WINDOW characters as well.
  let limitAt = 0;
  let codeFrom = -1, codeAt = -1, codeTrim = -1;
  for (let at = 0; at < labels.length; at++) {
    const label = labels[at]!, following = labels[at + 1];
    if (label.index < copied) continue;
    const name = splitCamelCase(label[1]!);
    const mandatory = MUST_MASK_LABEL.test(name);
    const anyLength = !mandatory && mode === "history" && HISTORY_ANY_LENGTH_LABEL.test(name);
    if (!mandatory && !anyLength && (!ownerMode || !GRADED_LABEL.test(name))) continue;
    if (mode === "strict" && !EXTRA_STRICT_LABEL.test(name) &&
      !OWNED_LABEL.test(text.slice(Math.max(0, label.index - 80), label.index))) continue;
    let from = label.index + label[0].length;
    const namePrefix = text.slice(Math.max(0, label.index - 3), label.index);
    const decoration = /([*_~`]{1,3})$/.exec(namePrefix)?.[1];
    if (decoration && text.startsWith(decoration, from)) from += decoration.length;
    while (text[from] === " " || text[from] === "\t") from++;
    // An explicit label at the end of a line can introduce a value on the next line.
    if (text[from] === "\r") from++;
    if (text[from] === "\n") {
      from++;
      while (text[from] === " " || text[from] === "\t") from++;
    }
    if (eol < from) {
      const newline = text.indexOf("\n", from);
      eol = newline === -1 ? text.length : newline;
    }
    if (following && following.index === from && /[ \t]/.test(text[from - 1] ?? "") && following.index < eol
      && (MUST_MASK_LABEL.test(splitCamelCase(following[1]!)) || GRADED_LABEL.test(splitCamelCase(following[1]!)))) continue;
    if (from >= eol || /^(?:«redacted(?: \d{1,9} chars| private key| provider credentials)?»|••••••)(?=$|[^\p{L}\p{N}_])/u.test(text.slice(from, from + 40)) || text.startsWith("-----BEGIN ", from)) continue;
    const closer = CLOSERS[text[from]!];
    let close = -1;
    if (closer) {
      close = nextCloser.get(closer) ?? from;
      if (close !== -1 && close <= from) {
        close = text.indexOf(closer, from + 1);
        nextCloser.set(closer, close);
      }
    }
    OWNER_HEAD.lastIndex = from;
    const first = OWNER_HEAD.exec(text)?.[0] ?? "";
    const emphasis = /^([*_~]{1,3})(\S+?)\1(?=\W|$)/.exec(first);
    // the phrase ends where the next SECRET label of its line starts (a spaced separator or a two-word label included); any other
    // `name:` after it is words of the phrase
    let limit = eol;
    if (limitAt <= at) limitAt = at + 1;
    while (limitAt < labels.length && labels[limitAt]!.index < eol
      && (labels[limitAt]!.index <= from || !LIMIT_LABEL.test(splitCamelCase(labels[limitAt]![1]!)))) limitAt++;
    if (limitAt < labels.length && labels[limitAt]!.index < eol) limit = labels[limitAt]!.index + limitOffset(labels[limitAt]![1]!);
    const structured = text[label.index - 1] === '"' && /"[ \t]*:$/.test(label[0]);
    while (ticked < label.index) {
      if (nextNewline < ticked) nextNewline = nextAt("\n", ticked);
      if (nextTick < ticked) nextTick = nextAt("`", ticked);
      const lineEnds = nextNewline < label.index;
      const stop = lineEnds ? nextNewline : label.index;
      for (; nextTick < stop; nextTick = nextAt("`", nextTick + 1)) ticks++;
      if (lineEnds) ticks = 0;
      ticked = lineEnds ? stop + 1 : stop;
    }
    // MAIN-RULING ownermask 2026-11-27: a label inside inline code owns the code's text up to its closing backtick
    const inCode = ticks % 2 === 1 && !closer;
    // the closing backtick and where the code ends once trailing whitespace is trimmed are found once per closer, not once per label
    // (every label of one span shares them; a long run of spaces before the closer was re-trimmed by each)
    if (inCode && !(codeFrom <= from && (codeAt === -1 ? codeFrom >= 0 : from <= codeAt))) {
      codeFrom = from;
      codeAt = text.indexOf("`", from);
      codeTrim = codeAt;
      while (codeTrim > 0 && /\s/.test(text[codeTrim - 1]!)) codeTrim--;
    }
    const codeEnd = inCode ? codeAt : -1;
    const code = codeEnd > from && codeEnd < eol ? text.slice(from, Math.max(from, codeTrim)) : "";
    if (code && !mandatory && !anyLength && !codeKeyLike(code.length > GRADE_WINDOW ? code.slice(0, GRADE_WINDOW) : code)) continue;
    const phrase = mandatory && !closer && !structured && !code ? text.slice(from, limit) : "";
    const quoted = close > from && close < eol;
    let value = code || (quoted ? text.slice(from + 1, close) : emphasis ? emphasis[2]!
      : trimmed(phrase ? phrase.slice(0, phraseEnd(phrase)) : first) || (phrase ? phrase.trim().split(/\s/, 1)[0]! : ""));
    if (!value) continue;
    const capped = first.length === GRADE_WINDOW && !code && !quoted && !emphasis && !phrase;
    // an inline-code or bracketed value is graded on its head, like a token (a span of many labels, or one far closer shared by many
    // labels, would be read whole once per label); a value whose head grades is masked whole, once, because `copied` then moves past it
    const seen = (code || quoted) && value.length > GRADE_WINDOW ? value.slice(0, GRADE_WINDOW) : value;
    if (!mandatory && !code && ((/^Bearer$/i.test(value) && !anyLength) || (!anyLength && !ownerZoneGrade(seen)))) continue;
    if (!mandatory && /(?:^|[ _-])(?:code|id)s?$/i.test(name)
      && !credentialShapeIn(seen)
      && !/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_]{16,}$/.test(seen)) continue;
    if (capped) {
      // graded on its head: a token that goes on is masked to its end, read once because `copied` then moves past it
      OWNER_TOKEN.lastIndex = from;
      value = trimmed(OWNER_TOKEN.exec(text)?.[0] ?? first);
    }
    from += quoted && !code ? 1 : !code ? emphasis?.[1]?.length ?? 0 : 0;
    const shown = mask(value);
    parts.push(text.slice(copied, from), shown);
    copied = from + value.length;
    edits?.({ start: from, end: copied, length: shown.length });
  }
  return copied ? parts.join("") + text.slice(copied) : text;
}

/** The labelled values the owner's own chat masks in place in this text, each as written. `joinAt`: the text is two texts read as one
 * (the recorder's reading of a reply after the one before it); a value that runs across the join is no value either text wrote. */
export function ownerZoneLabelValues(text: string, joinAt = -1): string[] {
  const values: string[] = [];
  ownerLabelValues(text, ({ start, end }) => { if (!(start < joinAt && end > joinAt)) values.push(text.slice(start, end)); });
  return values;
}

export function forEachMandatoryOwnerValue(text: string, consume: (value: string) => void): void {
  ownerLabelValues(text, ({ start, end }) => consume(text.slice(start, end)), "mandatory");
}

// Suffix assignments mask short values. Query values keep the QUERY_KEY rules.
const KEY_SUFFIX_ASSIGNMENT = /(?<![?&A-Za-z0-9_-])([A-Za-z0-9_-]+[_-]keys?)(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
const SECRET_FLAG = /--(token|password|passphrase|passwd|pwd|pin|api-key|apikey|secret|access-key|auth-token)(=|\s+)(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\3/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. At most the scheme's last 32 characters are matched
 * (a longer one keeps the rest as it was), with no word boundary before it, for the reason KEY_VALUE's name is not. */
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;


/** q1025-pwmask (MAIN-RULING :16122 (2), ARBITER arb-pwmask-r2): a password said in words, `my password hunter2`, `password is hunter2`,
 * `passcode 4471`. The single token after password or passcode (`is` between them optional) is masked when it could be a password: 4 or more
 * characters with a letter or digit and a digit, a symbol (not markdown's * _ ~), or a capital after a small letter. So `forgot my password
 * yesterday`, `password is OK`, `password 1` and `password (at least 8)` stay readable. Labelled forms (`password:`, `pwd=`, `passcode:`)
 * belong to the label rule (passcode is a label there like pin and pwd). A token holding `«redacted` is left as it is. The token is read
 * once and whole (atomic, no length cap): a match consumes its run and a miss cannot backtrack into it, so a long unbroken run costs one pass. */
const SPOKEN_PASSWORD = /\b(pass(?:word|code))(?:[ \t]+is)?[ \t]+(["'`]?)(?=([^\s"'`]+))\3\2?/giu;
const spokenPasswords: TrackedRule = (text, edits) => text.replace(SPOKEN_PASSWORD,
  (full: string, _name: string, quote: string, token: string, offset: number) => {
    let end = token.length;
    while (!quote && end > 0 && ".,;:!?)]".includes(token[end - 1]!)) end--;
    const value = token.slice(0, end);
    if (token.includes("«redacted") || !(value.length >= 4 && /[\p{L}\p{N}]/u.test(value) && (/\p{N}|[^\p{L}\p{N}'*_~-]/u.test(value) || /\p{Ll}\p{Lu}/u.test(value)))) return full;
    const at = full.length - (full.endsWith(quote + token + quote) && quote ? quote.length : 0) - token.length, shown = mask(value);
    edits?.({ start: offset + at, end: offset + at + value.length, length: shown.length });
    return full.slice(0, at) + shown + full.slice(at + value.length);
  });

const secretFlag = (owner: boolean, history = false): TrackedRule => (text, edits) => replaceTracked(text, SECRET_FLAG,
  (full, name: string, sep: string, quote: string, value: string) =>
    owner && !ownerZoneMustMask(name) && !(history && HISTORY_ANY_LENGTH_LABEL.test(name)) && !ownerZoneGrade(value) ? full : `--${name}${sep}${quote}${mask(value)}${quote}`, edits);
// A match starts at most 32 characters before a `://`, so only those starts are tried, left to right as the global search would.
// The global search retried the scheme from every letter: a long tool-call argument paid up to 32 passes over its text (H4).
const URL_USERINFO_AT = new RegExp(URL_USERINFO.source, "iy");
const urlUserinfo: TrackedRule = (text, edits) => {
  const parts: string[] = [];
  let copied = 0;
  for (let sep = text.indexOf("://"); sep !== -1; sep = text.indexOf("://", Math.max(sep + 1, copied))) {
    for (let at = Math.max(copied, sep - 32); at < sep; at++) {
      URL_USERINFO_AT.lastIndex = at;
      const found = URL_USERINFO_AT.exec(text);
      if (!found) continue;
      const [full, lead, value, sign] = found as unknown as [string, string, string, string];
      const shown = lead + mask(value) + sign;
      parts.push(text.slice(copied, at), shown);
      copied = at + full.length;
      if (shown !== full) edits?.({ start: at, end: copied, length: shown.length });
      break;
    }
  }
  return copied ? parts.join("") + text.slice(copied) : text;
};
const keySuffixAssignment: TrackedRule = (text, edits) => replaceTracked(text, KEY_SUFFIX_ASSIGNMENT,
  (_full, key: string, sep: string, quote: string, value: string) => key + sep + quote + mask(value) + quote, edits);
/** Credential pass for complete engine diagnostic captures. The audience boundary applies the turn policy after this formatting pass. */
const mustMaskValues: TrackedRule = (text, edits) => ownerLabelValues(text, edits, "strict");
/** A bearer value of 4 to 11 characters (BEARER takes 12 and more), for every reader who is not the owner: any value in an Authorization
 * header; elsewhere one that holds a letter and a digit, or a capital after a small letter, so `Bearer tokens`, `Bearer 2026`,
 * `Bearer v2` and `Bearer RFC6750` stay words. NOT covered outside such a header, as in 1.0.26: a value that is only letters in one case, only
 * digits, or under 4 characters, since it cannot be told from a word. Not in TEXT_RULES: the owner's own zones read that list. */
const anyCase = (word: string): string => word.replace(/[a-z]/g, letter => `[${letter.toUpperCase()}${letter}]`);
const SHORT_BEARER = new RegExp(String.raw`(?<=(\b${anyCase("authorization")}["']?\s{0,4}[=:]\s{0,4}["']?)?)(\b${anyCase("bearer")}\s+)(?![\w.~+/=-]*\b${anyCase("bearer")}\s)([\w.~+/=-]{4,11})(?![\w.~+/=-])`, "g");
const shortBearerValue = (full: string, header: string | undefined, lead: string, value: string): string =>
  header || (/[A-Za-z]/.test(value) && /\d/.test(value) && !/^(?:v[\d.]+|rfc[\d.-]+)$/i.test(value)) || /[a-z][A-Z]/.test(value) ? lead + mask(value) : full;
const shortBearer: TrackedRule = (text, edits) => replaceTracked(text, SHORT_BEARER, shortBearerValue, edits);
/** BEARER and SHORT_BEARER in one pass, for the turn check, which pays for every pass. */
const BEARER_PASS = new RegExp(`${BEARER.source}|${SHORT_BEARER.source}`, "g");
const bearerPass: TrackedRule = (text, edits) => replaceTracked(text, BEARER_PASS, (full, lead: string | undefined, value: string, header: string | undefined, shortLead: string, shortValue: string) =>
  lead ? lead + mask(value) : shortBearerValue(full, header, shortLead, shortValue), edits);
const textRules = [
  urlUserinfo, shortBearer, ...TEXT_RULES.map(([, rule]) => rule), keySuffixAssignment, secretFlag(false), mustMaskValues,
];
export const TEXT_SECRET_STAGES = [basicStage([trackedUserLabels,...textRules],textMarker)];
export const SINK_SECRET_STAGES = [basicStage([
  (value,edits,discardCarry)=>maskSecretLabelsToEnd(value,mask,undefined,edits,discardCarry),...textRules,
],textMarker)];
const formatDiagnostic:TrackedRule=(text,edits)=>replaceTracked(text,
  /((?:api[ _-]?key|apikey|secret|token|password|passwd|authorization|auth[ _-]?token|access[ _-]?key|private[ _-]?key)s?)[ \t]*[=:][ \t]*(«redacted \d{1,9} chars»)/gi,
  (_m,name,mark)=>`${name} ${mark}`,edits);
export const DIAGNOSTIC_SECRET_STAGES = [basicStage(textRules,textMarker),tracked(formatDiagnostic),...TEXT_SECRET_STAGES];
export const baseSecretsInText=(text:string)=>runStages(text,TEXT_SECRET_STAGES);
const ownerQuery = (history: boolean): TrackedRule => (text, edits) => replaceTracked(text, QUERY_KEY,
  (full, lead: string, value: string) => history && HISTORY_ANY_LENGTH_LABEL.test(lead.slice(1, -1)) ? lead + mask(value)
    : NUMERIC_VALUE.test(value) || !ownerZoneGrade(value) ? full : lead + mask(value), edits);
/** Stored history only (ASTRA precheck r59 High 1): `Bearer <token>` masks its token at any length (BEARER needs 12+ characters). */
const HISTORY_BEARER = /(\bBearer[ \t]+)([A-Za-z0-9._~+/=-]+)/gi;
const historyBearer: TrackedRule = (text, edits) => replaceTracked(text, HISTORY_BEARER, (_full, lead: string, value: string) => lead + mask(value), edits);
const ownerZoneStages = (history: boolean) => [basicStage([
  TEXT_RULES[0]![1], ownerQuery(history), secretFlag(true, history), ...(history ? [historyBearer] : []),
  (text, edits) => ownerLabelValues(text, edits, history ? "history" : "owner"),
  urlUserinfo, TEXT_RULES[1]![1], ...TEXT_RULES.slice(4).map(([, rule]) => rule), spokenPasswords,
], textMarker)];
// q1026-basemerge (MAIN-RULING :17923 (5) + :20658: redactbuild MINUS S1, the 1.0.25 owner label masking stays, redactbuild's generic
// token G stays): the stored strict text of an owner reply reads the 1.0.25 owner zone byte for byte (Q4 Rec A, every shared reader of
// the row takes it); the owner's own chat reads that zone plus G.
const OWNER_STORED_STAGES = ownerZoneStages(false);
const OWNER_ZONE_STAGES = [...OWNER_STORED_STAGES, basicStage([genericRule], textMarker)];
/** The owner's own stored-history reads (MAIN-RULING 2026-12-01T12:28:48Z): the owner zone, with a value under an api_key, apikey, token,
 * secret, password or bearer label masked at any length (HISTORY_ANY_LENGTH_LABEL). ownerCard = this pass without G (1.0.25 bytes). */
const OWNER_CARD_STAGES = ownerZoneStages(true);
const OWNER_HISTORY_STAGES = [...OWNER_CARD_STAGES, basicStage([genericRule], textMarker)];

// A saved website password can be known by value alone. Run the held-value
// scrubber after the shape pass so a replacement cannot break a provider key's prefix.

/** What a held secret becomes wherever it would have appeared. */
export const HELD_SECRET_MASK = "••••••";

const heldSecretScrubbers = new Set<(text: string) => string>();

/** Register a scrubber for held secret values; returns its removal. */
export function addHeldSecretScrubber(scrub: (text: string) => string): () => void {
  heldSecretScrubbers.add(scrub);
  return () => { heldSecretScrubbers.delete(scrub); };
}

export function scrubHeldSecrets(text: string): string {
  if (!text || heldSecretScrubbers.size === 0) return text;
  let out = text;
  for (const scrub of heldSecretScrubbers) out = scrub(out);
  return out;
}

const AUDIENCE_STAGES = {
  owner: OWNER_ZONE_STAGES,
  ownerHistory: OWNER_HISTORY_STAGES,
  ownerStored: OWNER_STORED_STAGES,
  ownerCard: OWNER_CARD_STAGES,
  shared: TEXT_SECRET_STAGES,
  sink: SINK_SECRET_STAGES,
  diagnostic: DIAGNOSTIC_SECRET_STAGES,
  credential: CREDENTIAL_SHAPE_STAGES,
};
export type RedactionAudience = keyof typeof AUDIENCE_STAGES;

export function redactText(text: string, audience: RedactionAudience): string {
  return text ? scrubHeldSecrets(maskVendorLast(text, AUDIENCE_STAGES[audience], textMarker)) : text;
}

export const redactOwnerZone = (text: string) => redactText(text, "owner");
export const redactOwnerHistory = (text: string) => redactText(text, "ownerHistory");
export const redactOwnerCard = (text: string) => redactText(text, "ownerCard");
export const redactSecretsInText = (text: string) => redactText(text, "shared");
export const redactSecretsForSink = (text: string) => redactText(text, "sink");
export const redactEngineDiagnosticCredentials = (text: string) => redactText(text, "diagnostic");
export const baseSecretsForSink = (text: string) => runStages(text, SINK_SECRET_STAGES);
export const baseDiagnosticCredentials = (text: string) => runStages(text, DIAGNOSTIC_SECRET_STAGES);

// The fixed budget includes the 14 independent prefix passes from c08bf7096b, even after provider detection was combined.
// These are positions in KEY_PREFIXES: add a new rule at its END. Later rules need no pass here, the combined pass finds them.
const FIXED_PREFIXES = [0, 1, 3, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16, 17].map(i => new RegExp(KEY_PREFIXES[i]!));
const PREFIX_HINT = /sk-|gh[pousr]_|github_pat_|gl(?:pat|dt|rtr?)-|xox[abposr]-|xapp-|AKIA|AIza|npm_|xai-|gsk_|hf_/i;

/** B3: each native compatibility pass reserves its input traversal before it
 * runs. A single dispatch scan avoids twenty passes over ordinary prose.
 * Original-coordinate spans keep a prior replacement from hiding a match. */
function compatibilitySpans(text: string, spend: ScanCharge, perChar = 0): SecretSpan[] {
  spend(text.length);
  const hints = new Set<string>();
  for (const m of text.matchAll(/authorization|Bearer|:\/\/|[_-]keys?=|passphrase|pin|password[ \t]|passcode|password|passwd|pwd|secret|private[ _-]?key|[=:]|[?&]|eyJ|-----BEGIN|--|[0-9]/gi)) {
    const hint = m[0].toLowerCase();
    hints.add(hint);
    if (hint.endsWith("=")) hints.add("=");
  }
  const out: SecretSpan[] = [];
  if (hints.has("authorization")) {
    // basicSpans exposes bounded visits; reserve the native input pass, then
    // charge its additional counted visits under the very same cap.
    spend(text.length);
    const work = { visits: 0, allocations: 0 };
    const spans = basicSpans(text, work); spend(work.visits - text.length);
    out.push(...spans.map(s => ({ from: s.start, to: s.end })));
  }
  const collect = (rule: TrackedRule) => {
    spend(text.length);
    rule(text, edit => { spend(); out.push({ from: edit.start, to: edit.end }); });
  };
  // Live ScanMeter callers have a per-character allowance and use the combined pass alone.
  if ((!Number.isFinite(perChar) || perChar < 1) && PREFIX_HINT.test(text)) {
    for (const prefix of FIXED_PREFIXES) {
      spend(text.length);
      for (const match of text.matchAll(prefix)) {
        spend();
        out.push({ from: match.index, to: match.index + match[0].length });
      }
    }
  }
  if (hints.has("://")) collect(urlUserinfo);
  if (["_key=", "_keys=", "-key=", "-keys="].some(hint => hints.has(hint))) collect(keySuffixAssignment);
  if (hints.has("--")) collect(secretFlag(false));
  if ((hints.has(":") || hints.has("=")) && [...hints].some(hint => /^(?:passphrase|passcode|pin|password|passwd|pwd|secret|private)/.test(hint))) collect(mustMaskValues);
  // a password said in words (`password hunter2`, `passcode 4471`); a `password:`, `pwd=` or `passcode:` label is read above
  if ([...hints].some(hint => /^(?:password[ \t]|passcode)$/.test(hint))) collect(spokenPasswords);
  // The primary scanner already performed every per-line label scan, on the
  // original input. Repeating maskSecretLabelsToEnd would duplicate that work.
  for (const [name, rule] of TEXT_RULES) {
    const needed = name === "PEM_BLOCK" ? hints.has("-----begin")
      : name === "BEARER" ? hints.has("bearer")
      : name === "KEY_VALUE" ? hints.has(":") || hints.has("=")
      : name === "QUERY_KEY" ? hints.has("?") || hints.has("&")
      : name === "JWT" ? hints.has("eyj")
      : name === "FINANCIAL_ID" ? [...hints].some(h => /^[0-9]$/.test(h))
      : false;
    if (!needed) continue;
    collect(name === "BEARER" ? bearerPass : rule);
  }
  return out;
}

/** The complete turn checker has ONE SSB cap, including all legacy passes.
 * Meter totals are returned by scan(), even when a later pass exhausts. */
export function scanTurnText(text: string, options: { mode?: "turn"; budget?: number; perChar?: number; vendor?: boolean } = {}): SecretScanResult {
  return scan(text, { mode: "turn", budget: options.budget ?? SECRET_SCAN_BUDGET, perChar: options.perChar, vendor: options.vendor, turnComplete: true }, (original, result, spend) => {
    if (heldSecretScrubbers.size > 0) {
      spend(original.length * heldSecretScrubbers.size);
      if (scrubHeldSecrets(original) !== original) {
        return { ...result, detected: true, text: "«redacted»", spans: [{ from: 0, to: original.length }] };
      }
    }
    const spans = [...(result.spans ?? []), ...compatibilitySpans(original, spend, options.perChar)];
    spend(spans.length * (1 + Math.ceil(Math.log2(spans.length + 1))));
    spans.sort((a, b) => a.from - b.from || b.to - a.to);
    const merged: { from: number; to: number }[] = [];
    for (const span of spans) {
      const last = merged.at(-1);
      if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
      else merged.push({ ...span });
    }
    const parts: string[] = []; let at = 0;
    for (const span of merged) { parts.push(original.slice(at, span.from), "«redacted»"); at = span.to; }
    parts.push(original.slice(at));
    return { ...result, spans: merged, text: parts.join(""), detected: merged.length > 0 };
  });
}
