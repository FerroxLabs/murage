// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OPUS-DESIGN q1024-forgetdesign H1 (q1024-forgetdesign-rv-r2/REVIEW.md): the one matcher memory_forget({words}) uses for saved memories,
// chat lines and notebook lines alike. A word matches as a whole word, never inside a longer word, so words=[Sam] takes "Sam" and "sam's"
// but never "same" or "sample". MAIN-RULING 2026-12-01T08:08:01Z (2), as OpenMausBot server/memory-entries.ts normalises: NFKC, toLowerCase
// and curly quotes folded to straight ones, on both sides (JOSÉ is José, an NFD é is an NFC é, O’Brien is O'Brien); a boundary is a Unicode
// letter, digit or mark. Spans are byte spans of the ORIGINAL text: each grapheme cluster is folded on its own and keeps its own bytes.
// No SQL pre-filter can fold the same way, so callers match here only (memory/forget-words.ts reads its rows unfiltered).
// No imports: memory/forget-words.ts, memory/forgotten-phrases.ts and workspace.ts share it.

/** The fold both sides of a match go through: NFKC, lower case, Greek final sigma as sigma (a grapheme lowercased alone never yields it),
 *  curly quotes straight. */
export const foldWords = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\u03C2/g, "\u03C3").replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC\uFF07]/g, "'").replace(/[\u201C\u201D\u201E\u201F\u2033\uFF02]/g, '"');
const WORD = /[\p{L}\p{N}\p{M}]/u;
const wordAt = (text: string, at: number): boolean => at >= 0 && at < text.length && WORD.test(String.fromCodePoint(text.codePointAt(at) ?? 32));
const wordBefore = (text: string, at: number): boolean => {
  if (at <= 0) return false;
  const low = text.charCodeAt(at - 1);
  return wordAt(text, low >= 0xdc00 && low <= 0xdfff && at >= 2 ? at - 2 : at - 1);
};
const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` folded, with each folded UTF-16 unit's original byte span (the grapheme cluster it came from). */
export function foldedView(text: string): { hay: string; from: number[]; to: number[] } {
  let hay = "", bytes = 0;
  const from: number[] = [], to: number[] = [];
  for (const { segment } of clusters.segment(text)) {
    const folded = foldWords(segment), size = Buffer.byteLength(segment);
    hay += folded;
    for (let i = 0; i < folded.length; i++) { from.push(bytes); to.push(bytes + size); }
    bytes += size;
  }
  return { hay, from, to };
}

/** Whether the folded `word` at `at` of the folded `hay` stands as a whole word (a boundary is asked only where the word itself starts or
 *  ends with a letter, digit or mark: "C++" and "#tag" match as typed). */
export function wholeAt(hay: string, at: number, word: string): boolean {
  return !((wordAt(word, 0) && wordBefore(hay, at)) || (wordBefore(word, word.length) && wordAt(hay, at + word.length)));
}

function spansWhere(text: string, words: readonly string[], whole: (hay: string, at: number, word: string) => boolean): Array<[number, number]> {
  const view = foldedView(text), spans: Array<[number, number]> = [];
  for (const raw of words) {
    // folded per grapheme cluster like the text (a whole-string fold differs at a word end: Greek final sigma)
    const word = foldedView(raw.trim()).hay;
    if (!word) continue;
    for (let at = view.hay.indexOf(word); at >= 0; at = view.hay.indexOf(word, at + 1)) {
      if (whole(view.hay, at, word)) spans.push([view.from[at]!, view.to[at + word.length - 1]!]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Every byte span of `text` (UTF-8) that holds one of the words as a whole word, folded, in order. */
export const wordSpans = (text: string, words: readonly string[]): Array<[number, number]> => spansWhere(text, words, wholeAt);

// ASTRA q1026-prod3 r4 pass 3: Chinese, Japanese, Korean, Thai and the other scripts written with no space between words, so a code
// inside such text ("您的验证码是Q7ZX4K。") has no word boundary at all. Script extensions, not scripts: the Japanese prolonged sound mark
// "ー" and "々" are script Common (OPUS rv on 5d15d11690).
export const NO_SPACE = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Bopo}\p{scx=Yiii}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}\p{scx=Tibt}\p{scx=Lana}\p{scx=Talu}\p{scx=Tale}\p{scx=Tavt}\p{scx=Java}\p{scx=Bali}]/u;
const DIGIT = /\p{N}/u, LETTER = /[\p{L}\p{M}]/u;
const charAt = (text: string, at: number): string => at >= 0 && at < text.length ? String.fromCodePoint(text.codePointAt(at)!) : "";
const charBefore = (text: string, at: number): string => {
  if (at <= 0) return "";
  const low = text.charCodeAt(at - 1);
  return charAt(text, low >= 0xdc00 && low <= 0xdfff && at >= 2 ? at - 2 : at - 1);
};
/** Whether `edge` and `next` read as one longer word: digit next to digit, or letter next to letter where both are of a spaced script. */
const joins = (edge: string, next: string): boolean => DIGIT.test(edge) ? DIGIT.test(next)
  : LETTER.test(edge) && LETTER.test(next) && !NO_SPACE.test(edge) && !NO_SPACE.test(next);

/** Every byte span of `text` that holds one of the short sources (a code, a PIN) the owner forgot: as wordSpans, but an edge is only
 *  refused where it would split one longer word ("cat" never in "concatenate", "1234" never in "123456"); a code against a letter of
 *  another kind or a no-space script is taken ("PIN123456", "是Q7ZX4K。"). */
export const shortSourceSpans = (text: string, words: readonly string[]): Array<[number, number]> => spansWhere(text, words, (hay, at, word) =>
  !joins(charAt(word, 0), charBefore(hay, at)) && !joins(charBefore(word, word.length), charAt(hay, at + word.length)));

/** Whether `text` holds one of the words as a whole word (wordSpans). */
export const holdsWords = (text: string, words: readonly string[]): boolean => wordSpans(text, words).length > 0;

/** `text` with each whole-word match replaced by "[forgotten]" (or `marker`): what alsoSaid shows of a removed line. */
export function maskSpans(text: string, spans: ReadonlyArray<readonly [number, number]>, marker = "[forgotten]"): string {
  const bytes = Buffer.from(text);
  let masked = "", at = 0;
  for (const [start, end] of spans) { if (start < at) { at = Math.max(at, end); continue; } masked += bytes.subarray(at, start).toString("utf8") + marker; at = end; }
  return masked + bytes.subarray(at).toString("utf8");
}
export const maskWords = (text: string, words: readonly string[]): string => maskSpans(text, wordSpans(text, words));

/** Only a distinctive record line can name part of another line. Count the words without list marks or padding. */
export function matchesInsideLine(line: string): boolean {
  const text = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ");
  const chars = [...text];
  return chars.filter(c => NO_SPACE.test(c) && LETTER.test(c)).length >= 12 ||
    (chars.length >= 20 && text.split(" ").filter(word => WORD.test(word)).length >= 4);
}
