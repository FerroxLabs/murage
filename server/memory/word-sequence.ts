// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import { digestSpans, phraseDigest } from "./forgotten-phrases.ts";
import { lineKeyed } from "./line-keys.ts";
import { foldWords, matchesInsideLine, maskSpans, messageSpans, NO_SPACE } from "./forget-match.ts";

type Word = { value: string; line: number; start: number; end: number; entry: number };
const list = /^\s*(?:[-*+]|\d{1,3}[.)])\s+/;
const heading = /^\s*(?:#{1,6}(?:\s|$)|```|~~~)/;
function words(lines: string[]): Word[] {
  const result: Word[] = [];
  let entry = 0;
  for (const [line, text] of lines.entries()) {
    const prefix = list.exec(text)?.[0].length ?? 0;
    const separate = heading.test(text) || !text.trim();
    if (prefix || separate) entry++;
    for (const token of text.slice(prefix).matchAll(/\]\([^)]*\)|[\p{L}\p{M}\p{N}]+/gu)) {
      if (token[0].startsWith("]")) continue; // link destination, not the displayed text
      const start = prefix + token.index;
      result.push({ value: foldWords(token[0]), line, entry, start, end: start + token[0].length });
    }
    if (separate) entry++;
  }
  return result;
}
const key = (tokens: Word[]) => `words:${tokens.length}:${createHash("sha256").update(tokens.map(t => t.value).join(" ")).digest("hex")}`;
export function recordQuoteKeys(line: string): string[] {
  if (!matchesInsideLine(line)) return [];
  const { units, digest } = phraseDigest(line).folded[0]!;
  const keys = [`text:${units}:${digest}`];
  const tokens = words([line]);
  if (!NO_SPACE.test(line) && matchesInsideLine(tokens.map(t => t.value).join(" "))) keys.push(key(tokens));
  return keys;
}

/** A rare word occurs just once in this document. Otherwise require the original exact match. */
function sequenceMatches(keys: ReadonlySet<string>) {
  const sizes = [...new Set([...keys].filter(k => k.startsWith("words:")).map(k => Number(k.split(":")[1])).filter(n => n >= 4))];
  return (lines: string[]) => {
    const found: Array<[Word,Word]> = [];
    if (!sizes.length) return found;
    const tokens = words(lines), counts = new Map<string, number>();
    for (const {value} of tokens) counts.set(value, (counts.get(value) ?? 0) + 1);
    for (const n of sizes) for (let i = 0; i + n <= tokens.length; i++) {
      const first = tokens[i]!, last = tokens[i + n - 1]!;
      if (first.entry !== last.entry) continue;
      const window = tokens.slice(i, i + n);
      if (window.some(t => counts.get(t.value) === 1) && keys.has(key(window)) && matchesInsideLine(window.map(t => t.value).join(" "))) found.push([first, last]);
    }
    return found;
  };
}

type Range = [number, number];

/** The same byte ranges drive live and carried presses, including the notebook pass after a crash. */
export function recordLines(keys: ReadonlySet<string>) {
  const quotes = [...keys].flatMap(key => {
    const m = /^text:(\d+):(\w+)$/.exec(key);
    return m ? [{ units: Number(m[1]), digest: m[2]! }] : [];
  });
  const sequences = sequenceMatches(keys);
  const seen = new Map<string, (readonly [number, number])[]>();
  let previous: string[] | undefined;
  const formatted = new Map<number, Range[]>();
  function ranges(line: string, i: number, lines: string[]): (readonly [number, number])[] {
    if (previous !== lines) {
      previous = lines;
      formatted.clear();
      for (const [first,last] of sequences(lines)) for (let n = first.line; n <= last.line; n++) {
        const part = lines[n]!, start = n === first.line ? first.start : 0, end = n === last.line ? last.end : part.length;
        const hits = formatted.get(n) ?? [];
        hits.push([Buffer.byteLength(part.slice(0,start)), Buffer.byteLength(part.slice(0,end))]);
        formatted.set(n,hits);
      }
    }
    let hits = seen.get(line);
    if (!hits) {
      hits = lineKeyed(line,keys) ? [[0,Buffer.byteLength(line)]] : messageSpans(line, value => digestSpans(quotes,value,"record"));
      if (line.length <= 256 && seen.size < 4096) seen.set(line,hits);
    }
    const extra = formatted.get(i);
    return extra ? [...hits,...extra].sort((a,b) => a[0]-b[0] || b[1]-a[1]) : hits;
  }
  function spans(text: string): Range[] {
    let at = 0;
    const result: Range[] = [];
    text.split("\n").forEach((line,i,lines) => {
      for (const [start,end] of ranges(line,i,lines)) {
        const prior = result.at(-1);
        if (prior && prior[1] >= at+start) prior[1] = Math.max(prior[1],at+end);
        else result.push([at+start,at+end]);
      }
      at += Buffer.byteLength(line)+1;
    });
    return result;
  }
  function edit(line: string, _file: string | undefined, i: number, lines: string[], pinned = false): boolean | string {
    const hits = ranges(line,i,lines);
    if (!hits.length) return false;
    const left = maskSpans(line,hits,"").trimEnd();
    const rest = left.replace(list, "").trim();
    if (/[\p{L}\p{N}]/u.test(rest)) return left;
    // Keep a pin even when only quote marks or the space between two quotes would remain.
    return pinned && !hits.some(([start,end]) => start === 0 && end === Buffer.byteLength(line)) ? "…" : true;
  }
  function cut(text: string, pinned = false): string {
    for (;;) {
      const next = text.split("\n").flatMap((line,i,lines) => {
        const change = edit(line,undefined,i,lines,pinned);
        return change === true ? [] : change === false ? line : change;
      }).join("\n");
      if (next === text) return text;
      text = next;
    }
  }
  return {spans,edit,cut};
}
