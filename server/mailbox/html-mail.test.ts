// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// HTML mail from strangers, read through ImapReadPort over a real TLS IMAP exchange. The expected texts were recorded with
// domutils 3.2.2 and hold unchanged with domutils 4, so moving the parser's libraries never changes what a person reads.
import { createHash } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ImapReadPort } from "./reader.ts";
import { settings } from "./verify.ts";
import { endpoint, identity } from "./testing/account-fixture.ts";

let mail: Awaited<ReturnType<typeof endpoint>>;
let port: ImapReadPort;
const trusted = getCACertificates("default");

beforeAll(async () => {
  const pair = identity();
  setDefaultCACertificates([...trusted, pair.cert]);
  mail = await endpoint("imap", pair);
  const config = settings.parse({ address: "reader@example.test", imap: mail.settings, smtp: mail.settings });
  port = new ImapReadPort("box", "OutboxCopy", () => ({ config, password: "fixture" }), () => {});
});
afterAll(() => { port?.close(); mail?.close(); setDefaultCACertificates(trusted); });

async function read(html: string) {
  mail.record.page = html;
  const result = await port.getMessage({} as never, "box", "box.s.1.1");
  if (result.kind !== "ok") throw new Error("mail read failed: " + JSON.stringify(result));
  return result.body.text as string;
}
const digest = (text: string) => [text.length, createHash("sha256").update(text).digest("hex").slice(0, 16)];
const nest = (tag: string, depth: number, inner: string) => `<${tag}>`.repeat(depth) + inner + `</${tag}>`.repeat(depth);

const newsletter = `<!DOCTYPE html><html><head><title>Hidden title</title><style>p{color:red}</style></head><body>
<table width="100%"><tr><td><table><tr><td><h1>Winter news &amp; offers</h1>
<p>Hello <b>Ana</b>,<br>your order is <i>on its way</i>&nbsp;&mdash; 3&nbsp;boxes &euro;12.</p>
<p><a href="https://shop.example.test/track?id=7&amp;x=1">Track it</a> or <a href="mailto:help@example.test">write to us</a>.</p>
<ul><li>First</li><li>Second<ol><li>Inner one</li><li>Inner two</li></ol></li></ul>
<img src="https://shop.example.test/a.png" alt="Red scarf"><hr>
<blockquote>Old reply<blockquote>Older reply</blockquote></blockquote>
<pre>keep   these
  spaces</pre></td></tr></table></td></tr></table>
<script>alert("no")</script></body></html>`;
const table = `<table><thead><tr><th>Item</th><th>Price</th></tr></thead><tbody><tr><td>Tea</td><td>4.00</td></tr>
<tr><td colspan="2">Total <a href="https://shop.example.test/bill">4.00</a></td></tr></tbody></table>`;
const broken = `<div><p>One<p>Two <b>bold <i>both</b> italic</i></span></td><li>loose item<li>next
<a href=https://shop.example.test/x>no quotes</a><table><td>cell<td>cell two<tr><td>row two</table>5 < 6 && 7 > 2 &unknown; &#x41;<br/><img alt=pic><p attr="open>swallowed</p><!-- never closed <p>gone</p>`;

it.each([
  ["newsletter", newsletter, "WINTER NEWS & OFFERS\n\nHello Ana,\nyour order is on its way — 3 boxes €12.\n\nTrack it [https://shop.example.test/track?id=7&x=1] or write to us\n[help@example.test].\n\n * First\n * Second\n   1. Inner one\n   2. Inner two\n\nRed scarf [https://shop.example.test/a.png]\n\n--------------------------------------------------------------------------------\n\n> Old reply\n> \n> > Older reply\n\nkeep   these\n  spaces"],
  ["table", table, "ItemPriceTea4.00 Total 4.00 [https://shop.example.test/bill]"],
  ["broken markup", broken, "One\n\nTwo bold both italicloose itemnext no quotes [https://shop.example.test/x]\n\ncellcell tworow two\n\n5 < 6 && 7 > 2 &unknown; A\npic"],
  ["400 nested blocks", nest("div", 400, "Deep but real"), "Deep but real"],
])("reads the same text from a %s mail", async (_name, html, text) => {
  expect(await read(html)).toBe(text);
});

it("reads the same text from a large report", async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => `<tr><td>${i}</td><td><a href="https://shop.example.test/${i}">Row ${i}</a></td></tr>`).join("");
  expect(digest(await read(`<h2>Report</h2><table>${rows}</table><p>The end</p>`))).toEqual([64187, "bdf14b8cc21699d6"]);
});

// 256 KiB is the most the reader fetches. The second shape alternates elements that never close each other.
it.each([["one element", "<b>", 63_000], ["alternating elements", "<rt><td>", 24_000], ["layout blocks", "<div><p>", 24_000], ["siblings", "<p>x</p>", 24_000]])("finishes a hostile mail of %s in bounded time", async (_name, unit, count) => {
  const started = performance.now();
  await read("Start" + unit.repeat(count) + "end");
  expect(performance.now() - started).toBeLessThan(5000);
}, 40_000);
