// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The rows of a .csv or .tsv file, for looking at. Nothing is worked out, renamed or rounded: every cell is the text in the file.

export interface TextTable { head: string[]; rows: string[][]; /** Columns that hold numbers only, so they line up on the right. */ numeric: boolean[] }

const SIGNS = [",", ";", "\t", "|"] as const;
/** More columns than this do not make a table a person can read here; the text itself does. */
export const TABLE_COLUMNS = 200;

export const isTableText = (path: string): boolean => /\.(csv|tsv)$/i.test(path);

/** The sign that parts the cells: the one seen most in the first line, outside quotes. */
function signOf(text: string): string {
  const seen = new Map<string, number>();
  for (let at = 0, quoted = false; at < text.length; at++) {
    const letter = text[at]!;
    if (letter === '"') quoted = !quoted;
    else if (!quoted && letter === "\n") break;
    else if (!quoted && (SIGNS as readonly string[]).includes(letter)) seen.set(letter, (seen.get(letter) ?? 0) + 1);
  }
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ",";
}

const NUMBER = /^[-+]?[\p{Sc}]?\s?\d[\d\s.,'’]*\s?[%\p{Sc}]?$/u;

/** Null when the text is not a table: an open quote, one column only, or too many. The text is shown as it is then. */
export function parseTable(path: string, content: string): TextTable | null {
  const text = content.replace(/^\uFEFF/, ""), sign = /\.tsv$/i.test(path) ? "\t" : signOf(text);
  const all: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, start = true;
  const endCell = () => { row.push(cell); cell = ""; start = true; };
  const endRow = () => { endCell(); if (row.length > 1 || row[0] !== "") all.push(row); row = []; };
  for (let at = 0; at < text.length; at++) {
    const letter = text[at]!;
    if (quoted) {
      if (letter !== '"') cell += letter;
      else if (text[at + 1] === '"') { cell += '"'; at++; }
      else quoted = false;
    } else if (letter === '"' && start) { quoted = true; start = false; }
    else if (letter === sign) endCell();
    else if (letter === "\n") endRow();
    else if (letter === "\r" && text[at + 1] === "\n") continue;
    else { cell += letter; start = false; }
  }
  if (quoted) return null;
  if (cell !== "" || row.length) endRow();
  const width = all.reduce((most, cells) => Math.max(most, cells.length), 0);
  if (width < 2 || width > TABLE_COLUMNS) return null;
  const [head = [], ...rows] = all.map(cells => (cells.length < width ? [...cells, ...Array<string>(width - cells.length).fill("")] : cells));
  const numeric = head.map((_, column) => {
    let some = false;
    for (const cells of rows) { const value = cells[column]!.trim(); if (!value) continue; if (!NUMBER.test(value)) return false; some = true; }
    return some;
  });
  return { head, rows, numeric };
}
