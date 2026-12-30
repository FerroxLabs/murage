// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F10, the small rules around the PDF reader and the package it comes in. The reader itself is proven in a real browser
// (src/e2e/pdf-preview.human.spec.ts).
import { existsSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ GlobalWorkerOptions: {}, PDFWorker: {}, RenderingCancelledException: class {}, TextLayer: class {}, getDocument: () => ({}) }));
const { TookTooLong, canvasRatio, webLink, within } = await import("./pdf-document");
const { pagesToDraw, PDF_DRAWN_PAGES } = await import("@/components/files/PdfView");
const read = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");

it("only a link to the web or to a mail address is a link", () => {
  for (const url of ["https://example.com/a", "http://example.com", "mailto:a@example.com"]) expect(webLink(url)).toBe(url);
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "murage://open", "blob:https://example.com/1", "page.html", "", null, undefined, 4]) expect(webLink(url)).toBeNull();
});
it("a page is sharp on the screen, and never a canvas too large to make", () => {
  expect(canvasRatio(600, 800, 2)).toBe(2);
  for (const [width, height] of [[600, 900_000], [900_000, 600], [8_000, 8_000]] as const) {
    const ratio = canvasRatio(width, height, 3);
    expect(Math.max(width, height) * ratio).toBeLessThanOrEqual(8_192.001);
    expect(width * height * ratio * ratio).toBeLessThanOrEqual(16_000_001);
  }
});
it("draws what is on screen first and a few around it, never more", () => {
  expect(pagesToDraw(1, 1, 2)).toEqual([1, 2]);
  expect(pagesToDraw(50, 51, 2_000)).toEqual([50, 51, 52, 49, 53, 48]);
  expect(pagesToDraw(2_000, 2_000, 2_000)).toEqual([2_000, 1_999, 1_998]);
  expect(pagesToDraw(1, 900, 2_000)).toHaveLength(PDF_DRAWN_PAGES);
});
it("work that takes too long is an error of its own; other errors stay what they are", async () => {
  await expect(within(new Promise(() => {}), 5)).rejects.toBeInstanceOf(TookTooLong);
  await expect(within(Promise.reject(new RangeError("x")), 50)).rejects.toBeInstanceOf(RangeError);
  expect(await within(Promise.resolve(3), 5)).toBe(3);
});
it("the package comes without the two optional ones, and no other version of it is locked", () => {
  const lock = read("pnpm-lock.yaml"), wanted = (JSON.parse(read("package.json")) as { dependencies: Record<string, string> }).dependencies["pdfjs-dist"]!;
  expect(wanted).toMatch(/^\d+\.\d+\.\d+$/);
  expect([...lock.matchAll(/^ {2}pdfjs-dist@([^:]+):/gm)].map(match => match[1])).toEqual([wanted, wanted]);
  expect(lock).not.toMatch(/^ {2}'?(?:@napi-rs\/canvas|node-readable-to-web-readable-stream)/m);
  expect(lock).toMatch(new RegExp(`^ {2}pdfjs-dist@${wanted.replaceAll(".", "\\.")}: \\{\\}$`, "m"));
  for (const name of ["@napi-rs/canvas", "node-readable-to-web-readable-stream"]) expect(existsSync(new URL(`../../node_modules/${name}`, import.meta.url))).toBe(false);
});
it("the notice names it, with the licences of what comes along", () => {
  expect(read("NOTICE")).toContain("pdfjs-dist");
  expect(read("electron-builder.yml")).toContain("  - from: third_party/pdfjs\n    to: licenses/pdfjs\n");
  for (const file of ["LICENSE", "LICENSE_CMAPS", "LICENSE_FOXIT", "LICENSE_JBIG2", "LICENSE_OPENJPEG", "LICENSE_PDFJS_JBIG2", "LICENSE_PDFJS_OPENJPEG"]) expect(existsSync(new URL(`../../third_party/pdfjs/${file}`, import.meta.url)), file).toBe(true);
});
