// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A PDF, read and drawn here in the window for the Files preview (FILESUI-1029 F10). This module and pdf.js load only when a PDF is opened.
// Everything comes from Murage's own bundle and nothing from a network address. pdf.js reads the file in its own worker, never in the
// server and never on the page's thread. Nothing in the file runs: the scripting part of pdf.js is not in the bundle, forms are only drawn,
// attachments are not offered, and a web link waits for a click.
import { GlobalWorkerOptions, PDFWorker, RenderingCancelledException, TextLayer, getDocument, type PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url&no-inline";
import rendererUrl from "pdfjs-dist/legacy/build/pdf.renderer.min.mjs?url&no-inline";

/** The most pages Murage lays out. A longer file opens in its own app. */
export const PDF_MAX_PAGES = 5_000;
/** How long a file may take to open, and one page to draw. */
export const PDF_WAIT_MS = 30_000;
const MAX_PIXELS = 16_000_000, MAX_SIDE = 8_192, MAX_IMAGE_PIXELS = 134_217_728, MAX_LINKS = 500;

// What some files need besides themselves: character tables (Chinese, Japanese, Korean), two symbol fonts, two picture formats of scans.
const PARTS = import.meta.glob<string>([
  "/node_modules/pdfjs-dist/cmaps/*.bcmap", "/node_modules/pdfjs-dist/standard_fonts/Foxit{Symbol,Dingbats}.pfb", "/node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm",
], { query: "?url&no-inline", import: "default", eager: true });
const partUrls = new Map(Object.entries(PARTS).map(([path, url]) => [path.split("/").at(-1)!, url]));
class BundledParts {
  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    const url = partUrls.get(filename);
    if (!url) throw new Error(`${filename} is not part of the bundle`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${filename} could not be read`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

export interface PdfLink { url: string; left: number; top: number; width: number; height: number }
export interface PdfDrawing { canvas: HTMLCanvasElement; text: HTMLElement; links: PdfLink[] }
export interface PdfPage {
  width: number; height: number;
  /** Draws the page this many CSS pixels wide. Undefined: it was stopped first. */
  draw(width: number, signal: AbortSignal): Promise<PdfDrawing | undefined>;
}
export interface PdfFile { pages: number; page(number: number): Promise<PdfPage>; close(): void }

export class TookTooLong extends Error {}
/** The work, or an error once it took too long. */
export function within<T>(work: Promise<T>, ms = PDF_WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TookTooLong("took too long")), ms); })]).finally(() => clearTimeout(timer));
}

/** Only a link to the web or to a mail address, never a script or a file. */
export function webLink(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try { return ["http:", "https:", "mailto:"].includes(new URL(url).protocol) ? url : null; } catch { return null; }
}

/** How many canvas pixels stand for one CSS pixel: sharp on this screen, and never a canvas too large to make. */
export function canvasRatio(width: number, height: number, screen: number): number {
  return Math.min(screen, Math.sqrt(MAX_PIXELS / (width * height)), MAX_SIDE / Math.max(width, height));
}

type InTurn = <T>(signal: AbortSignal, work: () => Promise<T | undefined>) => Promise<T | undefined>;

export async function openPdf(data: Uint8Array, signal: AbortSignal): Promise<PdfFile> {
  // Murage's own workers, handed over: without the first pdf.js would read the file on the page's thread, where a broken file could
  // stall it, and both must end with the file, also when they are busy.
  const thread = new Worker(workerUrl, { type: "module" }), drawer = new Worker(rendererUrl, { type: "module" });
  const worker = PDFWorker.create({ port: thread, verbosity: 0 });
  GlobalWorkerOptions.rendererPorts = [drawer];
  const task = getDocument({ data, worker, verbosity: 0, enableXfa: false, useWorkerFetch: false, BinaryDataFactory: BundledParts, maxImageSize: MAX_IMAGE_PIXELS });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    void task.destroy().catch(() => {});
    worker.destroy();
    thread.terminate();
    drawer.terminate();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    const broken = new Promise<never>((_, reject) => { thread.addEventListener("error", () => reject(new Error("the PDF reader did not start")), { once: true }); });
    const file = await within(Promise.race([task.promise, broken]));
    if (file.numPages > PDF_MAX_PAGES) throw new Error("too many pages");
    // One page at a time, so that each has its own time and the ones on screen come first.
    let turn: Promise<unknown> = Promise.resolve();
    const inTurn: InTurn = (signal, work) => {
      const mine = turn.then(() => (signal.aborted ? undefined : within(work())));
      turn = mine.catch(() => {});
      return mine;
    };
    return { pages: file.numPages, page: async number => pageOf(await file.getPage(number), inTurn), close };
  } catch (error) { close(); throw error; }
}

function pageOf(page: PDFPageProxy, inTurn: InTurn): PdfPage {
  const size = page.getViewport({ scale: 1 });
  if (!(size.width > 0 && size.height > 0 && Number.isFinite(size.width / size.height))) throw new Error("the page has no size");
  return {
    width: size.width, height: size.height,
    draw: (width, signal) => inTurn(signal, async () => {
      const viewport = page.getViewport({ scale: width / size.width });
      const ratio = canvasRatio(viewport.width, viewport.height, globalThis.devicePixelRatio || 1);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      const drawing = page.render({ canvas, viewport, background: "white", transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0] });
      const text = document.createElement("div");
      text.className = "fl-pdf-text";
      text.style.setProperty("--total-scale-factor", String(viewport.scale));
      const words = new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
      const stop = () => { drawing.cancel(); words.cancel(); };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      try {
        // The words only make the page readable aloud and copyable, and the links clickable; a page without them still shows.
        const [, links] = await Promise.all([drawing.promise, linksOf(page, viewport).catch(() => []), words.render().catch(() => {})]);
        return signal.aborted ? undefined : { canvas, text, links };
      } catch (error) {
        if (signal.aborted || error instanceof RenderingCancelledException) return undefined;
        throw error;
      } finally { signal.removeEventListener("abort", stop); page.cleanup(); }
    }),
  };
}

async function linksOf(page: PDFPageProxy, viewport: ReturnType<PDFPageProxy["getViewport"]>): Promise<PdfLink[]> {
  const links: PdfLink[] = [];
  for (const { subtype, url: target, rect } of await page.getAnnotations()) {
    const url = subtype === "Link" ? webLink(target) : null;
    if (!url || !Array.isArray(rect) || links.length >= MAX_LINKS) continue;
    const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]) as [number, number], [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]) as [number, number];
    links.push({
      url, left: 100 * Math.min(x1, x2) / viewport.width, top: 100 * Math.min(y1, y2) / viewport.height,
      width: 100 * Math.abs(x2 - x1) / viewport.width, height: 100 * Math.abs(y2 - y1) / viewport.height,
    });
  }
  return links;
}
