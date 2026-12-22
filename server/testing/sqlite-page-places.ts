// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 q1026-forgetfree (H117; owner of this file = q1026-forgetfree). Test helper: says where a byte of a SQLite main file sits, read from
// the raw bytes alone (no connection): on the free list, in a row's cell or overflow chain (with the table or index that owns it), or in bytes
// no row owns (the gap or a free block of a tree page, the unused tail of a row's last overflow page, a page nothing points at).
// A page is called a tree page only when a walk from sqlite_schema reaches it and its header is plausible; never from its first byte alone.

const varint = (bytes: Buffer, at: number): [number, number] => {
  let value = 0;
  for (let k = 0; k < 8; k++) { const byte = bytes[at + k] ?? 0; value = value * 128 + (byte & 0x7f); if (!(byte & 0x80)) return [value, k + 1]; }
  return [value * 256 + (bytes[at + 8] ?? 0), 9];
};
const serialSize = (type: number) => type >= 12 ? Math.floor((type - 12) / 2) : [0, 1, 2, 3, 4, 6, 8, 8, 0, 0, 0, 0][type]!;

export interface PagePlaces {
  size: number; pages: number; free: number;
  /** ":free", ":cell of T", ":overflow of T" (bytes a row of T owns), or bytes no row owns: ":gap of T", ":freeblock of T", ":fragment of T",
   *  ":overflow-tail of T", ":header of T", ":ptrmap", ":orphan". */
  place(page: number, offset: number): string;
  /** every place of `words` in the file, as "page N<place>" */
  find(words: string): string[];
}
/** True for a place a stored row owns (its cell or its overflow chain). */
export const ownedByRow = (place: string) => /:(cell|overflow) of /.test(place);

export function sqlitePagePlaces(main: Buffer): PagePlaces {
  const size = main.length >= 100 ? (main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16)) : 4096, usable = size - (main[20] ?? 0), pages = Math.floor(main.length / size);
  const free = new Set<number>();
  for (let trunk = main.length >= 100 ? main.readUInt32BE(32) : 0; trunk > 0 && trunk <= pages && !free.has(trunk);) {
    const at = (trunk - 1) * size, leaves = Math.min(main.readUInt32BE(at + 4), Math.floor(size / 4) - 2); free.add(trunk);
    for (let k = 0; k < leaves; k++) free.add(main.readUInt32BE(at + 8 + 4 * k));
    trunk = main.readUInt32BE(at);
  }
  const owner = new Map<number, string>(), cells = new Map<number, Array<[number, number]>>(), overflowUsed = new Map<number, number>(), roots: Array<[string, number]> = [];
  const walk = (page: number, name: string, schema: boolean): void => {
    if (page < 1 || page > pages || owner.has(page) || free.has(page)) return;
    const base = (page - 1) * size, header = page === 1 ? 100 : 0, kind = main[base + header]!;
    if (kind !== 13 && kind !== 5 && kind !== 10 && kind !== 2) return;
    const interior = kind === 5 || kind === 2, count = main.readUInt16BE(base + header + 3), content = main.readUInt16BE(base + header + 5) || 65536, pointers = header + (interior ? 12 : 8);
    if (pointers + 2 * count > content || content > size) return; // not a plausible tree page: stays ":orphan"
    owner.set(page, name);
    const extents: Array<[number, number]> = []; cells.set(page, extents);
    for (let k = 0; k < count; k++) {
      const cell = main.readUInt16BE(base + pointers + 2 * k); let at = base + cell;
      if (cell < content || cell >= size) continue;
      if (interior) { walk(main.readUInt32BE(at), name, schema); at += 4; }
      if (kind === 5) { extents.push([cell, cell + 4 + varint(main, at)[1]]); continue; }
      const [payload, used] = varint(main, at); at += used;
      if (kind === 13) at += varint(main, at)[1];
      const maxLocal = kind === 13 ? usable - 35 : Math.floor((usable - 12) * 64 / 255) - 23, minLocal = Math.floor((usable - 12) * 32 / 255) - 23, kept = minLocal + (payload - minLocal) % (usable - 4);
      const local = payload <= maxLocal ? payload : kept <= maxLocal ? kept : minLocal;
      extents.push([cell, at - base + local + (payload > local ? 4 : 0)]);
      if (schema && kind === 13) { // a sqlite_schema row: type, name, tbl_name, rootpage, sql
        const [headerSize, first] = varint(main, at), types: number[] = [];
        for (let h = at + first; h < at + headerSize && types.length < 4;) { const [type, n] = varint(main, h); types.push(type); h += n; }
        if (types.length === 4) {
          const nameAt = at + headerSize + serialSize(types[0]!), rootAt = nameAt + serialSize(types[1]!) + serialSize(types[2]!), width = serialSize(types[3]!);
          const root = types[3] === 9 ? 1 : width && rootAt + width <= at + local ? main.readUIntBE(rootAt, width) : 0;
          if (root > 0) roots.push([main.toString("utf8", nameAt, nameAt + serialSize(types[1]!)), root]);
        }
      }
      for (let next = payload > local ? main.readUInt32BE(at + local) : 0, rest = payload - local; next > 0 && next <= pages && !owner.has(next) && !free.has(next); next = main.readUInt32BE((next - 1) * size)) {
        owner.set(next, name); overflowUsed.set(next, 4 + Math.min(rest, usable - 4)); rest -= Math.min(rest, usable - 4);
      }
    }
    if (interior) walk(main.readUInt32BE(base + header + 8), name, schema);
  };
  if (pages > 0) walk(1, "sqlite_schema", true);
  for (const [name, root] of roots) walk(root, name, false);
  const mapped = main.length >= 100 && main.readUInt32BE(52) !== 0, perMap = Math.floor(usable / 5) + 1;
  const place = (page: number, offset: number): string => {
    if (free.has(page)) return ":free";
    const name = owner.get(page);
    if (name === undefined) return mapped && page >= 2 && (page - 2) % perMap === 0 ? ":ptrmap" : ":orphan";
    const used = overflowUsed.get(page);
    if (used !== undefined) return offset < used ? `:overflow of ${name}` : `:overflow-tail of ${name}`;
    const base = (page - 1) * size, header = page === 1 ? 100 : 0, kind = main[base + header]!, count = main.readUInt16BE(base + header + 3), content = main.readUInt16BE(base + header + 5) || 65536;
    if (offset < header + (kind === 5 || kind === 2 ? 12 : 8) + 2 * count) return `:header of ${name}`;
    if (offset < content) return `:gap of ${name}`;
    for (let block = main.readUInt16BE(base + header + 1), hops = 0; block > 0 && block + 4 <= size && hops < size; block = main.readUInt16BE(base + block), hops++)
      if (offset >= block && offset < block + main.readUInt16BE(base + block + 2)) return `:freeblock of ${name}`;
    return (cells.get(page) ?? []).some(([from, to]) => offset >= from && offset < to) ? `:cell of ${name}` : `:fragment of ${name}`;
  };
  const find = (words: string): string[] => {
    const found: string[] = [];
    for (let at = main.indexOf(words); at >= 0; at = main.indexOf(words, at + 1)) { const page = Math.floor(at / size) + 1; found.push(`page ${page}${place(page, at % size)}`); }
    return [...new Set(found)];
  };
  return { size, pages, free: free.size, place, find };
}
