// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Public-address test shared by own-server validation and the guarded web-read transport.
import { isIPv4, isIPv6 } from "node:net";

function ipv4Public(address: string): boolean {
  const o = address.split(".").map(Number);
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function ipv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  // an embedded IPv4 tail counts as two groups
  const expand = (items: string[]) => items.flatMap((item) => {
    if (!item.includes(".")) return [parseInt(item, 16)];
    const q = item.split(".").map(Number) as [number, number, number, number];
    return [q[0] * 256 + q[1], q[2] * 256 + q[3]];
  });
  const h = expand(head);
  const t = expand(tail);
  const fill = 8 - h.length - t.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...h, ...Array<number>(Math.max(fill, 0)).fill(0), ...t];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Only global unicast (2000::/3) outside the documentation range. Mapped,
 * loopback, unique-local, link-local, multicast and the rest are refused. */
function ipv6Public(address: string): boolean {
  const g = ipv6Groups(address);
  if (!g) return false;
  if (g[0]! < 0x2000 || g[0]! > 0x3fff) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  if (g[0] === 0x2002) return false; // 6to4 embeds an IPv4 address we do not check
  if (g[0] === 0x2001 && g[1] === 0) return false; // Teredo (2001::/32) embeds one too
  return true;
}

export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return ipv4Public(address);
  if (isIPv6(address) && !address.includes("%")) return ipv6Public(address);
  return false;
}
