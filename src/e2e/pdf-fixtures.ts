// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Small PDFs written by hand for the Files preview tests: a plain one, one full of things that would run or open by themselves, one locked
// with a password, a broken one and a very long one.
import { createHash } from "node:crypto";

type Options = { catalog?: string; page?: (number: number) => string; /** Object 5 and on. */ objects?: string[]; password?: string };
const latin = (text: string) => Buffer.from(text, "latin1");
const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();

/** RC4, the cipher of a PDF locked the oldest way. */
function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i]! + key[i % key.length]!) & 255; [s[i], s[j]] = [s[j]!, s[i]!]; }
  let i = 0, j = 0;
  return Buffer.from(data.map(byte => { i = (i + 1) & 255; j = (j + s[i]!) & 255; [s[i], s[j]] = [s[j]!, s[i]!]; return byte ^ s[(s[i]! + s[j]!) & 255]!; }));
}

/** One text a page, each on its own sheet. */
export function pdfOf(texts: string[], { catalog = "", page = () => "", objects = [], password }: Options = {}): Buffer {
  const first = 5 + objects.length, id = md5(latin("fixture")), hex = (value: Buffer) => `<${value.toString("hex")}>`;
  let key: Buffer | undefined, encrypt = "";
  if (password !== undefined) {
    const filler = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex"), padded = Buffer.concat([latin(password), filler]).subarray(0, 32);
    const owner = rc4(md5(padded).subarray(0, 5), padded), rights = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
    key = md5(padded, owner, rights, id).subarray(0, 5);
    encrypt = `/Encrypt <</Filter/Standard/V 1/R 2/O ${hex(owner)}/U ${hex(rc4(key, filler))}/P -4>>/ID [${hex(id)}${hex(id)}]`;
  }
  const stream = (number: number, text: string) => {
    const plain = latin(`BT /F1 24 Tf 60 720 Td (${text}) Tj ET`);
    const data = key ? rc4(md5(key, Buffer.from([number & 255, (number >> 8) & 255, (number >> 16) & 255, 0, 0])).subarray(0, 10), plain) : plain;
    return Buffer.concat([latin(`<</Length ${data.length}>>stream\n`), data, latin("\nendstream")]);
  };
  const all: Buffer[] = [
    latin(`<</Type/Catalog/Pages 2 0 R${catalog}>>`),
    latin(`<</Type/Pages/Count ${texts.length}/Kids[${texts.map((_, index) => `${first + index * 2} 0 R`).join(" ")}]>>`),
    latin("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"), latin("null"), ...objects.map(latin),
    ...texts.flatMap((text, index) => [
      latin(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents ${first + index * 2 + 1} 0 R${page(index + 1)}>>`),
      stream(first + index * 2 + 1, text),
    ]),
  ];
  const parts: Buffer[] = [latin("%PDF-1.7\n")], at: number[] = [];
  let length = parts[0]!.length;
  const add = (part: Buffer) => { parts.push(part); length += part.length; };
  all.forEach((body, index) => { at.push(length); add(latin(`${index + 1} 0 obj\n`)); add(body); add(latin("\nendobj\n")); });
  const table = length;
  add(latin(`xref\n0 ${all.length + 1}\n0000000000 65535 f \n${at.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size ${all.length + 1}/Root 1 0 R${encrypt}>>\nstartxref\n${table}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** A file that tries: scripts when it opens and when a page shows, a form that sends, a program to start, an attached file, a script as a link. */
export const busyPdf = (web: string, trap: string) => pdfOf(["Invoice 2041"], {
  catalog: `/OpenAction 5 0 R/AA<</WC 5 0 R>>/Names<</JavaScript<</Names[(a) 5 0 R]>>/EmbeddedFiles<</Names[(run.sh) 6 0 R]>>>>/AcroForm<</Fields[9 0 R]/NeedAppearances true>>`,
  page: () => "/AA<</O 5 0 R>>/Annots[8 0 R 9 0 R 10 0 R 11 0 R]",
  objects: [
    `<</S/JavaScript/JS(app.alert\\(1\\); this.submitForm\\("${trap}/script"\\); app.launchURL\\("${trap}/launch"\\); globalThis.ranFromPdf = 1;)>>`,
    "<</Type/Filespec/F(run.sh)/EF<</F 7 0 R>>>>", "<</Type/EmbeddedFile/Length 2>>stream\nhi\nendstream",
    `<</Type/Annot/Subtype/Link/Rect[60 600 300 640]/A<</S/URI/URI(${web})>>>>`,
    `<</Type/Annot/Subtype/Widget/FT/Btn/Ff 65536/T(send)/Rect[60 500 300 540]/A<</S/SubmitForm/F(${trap}/form)>>/AA<</PV 5 0 R>>>>`,
    "<</Type/Annot/Subtype/Link/Rect[60 400 300 440]/A<</S/URI/URI(javascript:globalThis.ranFromPdf=2)>>>>",
    "<</Type/Annot/Subtype/Link/Rect[60 300 300 340]/A<</S/Launch/F(calc.exe)>>>>",
  ],
});
export const brokenPdf = () => Buffer.concat([latin("%PDF-1.7\n"), Buffer.alloc(4000, 7), latin("\n%%EOF\n")]);

/** What needs the reader's extra parts: Japanese text by a character map the file only names, and a scan's picture (a black JPEG 2000 square). */
const SQUARE = Buffer.from("AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAEAAAABAAAQgHAAAAAAAPY29scgEAAAAAABEAAACfanAyY/9P/1EAKQAAAAAAEAAAABAAAAAAAAAAAAAAAQAAAAEAAAAAAAAAAAAAAQcBAf9SAAwAAAABAAYCAgAA/1wAKSJ/IH7gfuB+oHbwdvB2wG8AbwBu4GdQZ1BnaFAFUAVQR1fTV9NXYv9kABEAAUxhdmM2MC4zMS4xMDL/kAAKAAAAAAAcAAH/k8/8ABAJm/9/AAAAAAAA/9k=", "base64").toString("hex");
export const scanPdf = () => pdfOf(["\x90\xbf\x8b\x81\x8f\x91) Tj ET q 200 0 0 200 60 300 cm /Im0 Do Q BT ("], {
  page: () => "/Resources<</Font<</F1 5 0 R>>/XObject<</Im0 8 0 R>>>>",
  objects: [
    "<</Type/Font/Subtype/Type0/BaseFont/MS-Gothic/Encoding/90ms-RKSJ-H/DescendantFonts[6 0 R]>>",
    "<</Type/Font/Subtype/CIDFontType2/BaseFont/MS-Gothic/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/FontDescriptor 7 0 R/DW 1000>>",
    "<</Type/FontDescriptor/FontName/MS-Gothic/Flags 4/FontBBox[0 -137 1000 859]/ItalicAngle 0/Ascent 859/Descent -137/CapHeight 700/StemV 80>>",
    `<</Type/XObject/Subtype/Image/Width 16/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/ASCIIHexDecode/JPXDecode]/Length ${SQUARE.length + 1}>>stream\n${SQUARE}>\nendstream`,
  ],
});
