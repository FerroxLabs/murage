// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An opened PDF (FILESUI-1029 F10, design memory-files-2, picture f-previews): white pages on grey, with "Page 1 of 2" at the foot.
// Only the pages near the ones on screen are drawn, so a long file opens as quickly as a short one.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { TookTooLong, openPdf, within, type PdfDrawing, type PdfFile } from "@/lib/pdf-document";
import { FileTooLarge, workspaceFileBytes } from "@/lib/workspace-download";
import type { WorkspaceScopeRef } from "../../../shared/workspace-files";

/** The largest PDF read into the window. */
export const PDF_MAX_BYTES = 100 * 1024 * 1024;
/** How many pages are drawn at a time. */
export const PDF_DRAWN_PAGES = 6;

/** The pages to draw: those on screen first, then the ones just after and before, never more than a few. */
export function pagesToDraw(first: number, last: number, pages: number): number[] {
  const list: number[] = [];
  for (let page = first; page <= last; page++) list.push(page);
  for (let step = 1; step <= 2; step++) list.push(last + step, first - step);
  return list.filter(page => page >= 1 && page <= pages).slice(0, PDF_DRAWN_PAGES);
}

export default function PdfView({ scope, path, bytes, name, cannot, tooLarge }: {
  scope: WorkspaceScopeRef; path: string; bytes: number; name: string;
  /** Said instead when the file cannot be shown, or is too large to. */
  cannot: ReactNode; tooLarge: ReactNode;
}) {
  const [file, setFile] = useState<PdfFile | null>(null), [shape, setShape] = useState(1);
  const [failed, setFailed] = useState<"cannot" | "large" | null>(bytes > PDF_MAX_BYTES ? "large" : null);
  const { botId, threadId } = scope;
  useEffect(() => {
    if (bytes > PDF_MAX_BYTES) return;
    const controller = new AbortController();
    let opened: PdfFile | undefined;
    void (async () => {
      try {
        const data = await within(workspaceFileBytes({ botId, threadId }, path, { signal: controller.signal, most: PDF_MAX_BYTES }));
        if (controller.signal.aborted) return;
        opened = await openPdf(data, controller.signal);
        const first = await within(opened.page(1));
        if (controller.signal.aborted) { opened.close(); return; }
        setShape(first.width / first.height);
        setFile(opened);
      } catch (error) {
        opened?.close();
        if (!controller.signal.aborted) { controller.abort(); setFailed(error instanceof FileTooLarge ? "large" : "cannot"); }
      }
    })();
    return () => { controller.abort(); opened?.close(); };
  }, [botId, threadId, path, bytes]);
  // A page that never finishes keeps the reader busy, so the whole preview ends.
  const lost = useCallback(() => setFailed("cannot"), []);
  useEffect(() => { if (failed) file?.close(); }, [failed, file]);
  if (failed) return failed === "large" ? tooLarge : cannot;
  if (!file) return <p role="status" className="fl-mid">{t("workspacePane.opening", { name })}</p>;
  return <Pages file={file} shape={shape} onLost={lost} />;
}

function Pages({ file, shape, onLost }: { file: PdfFile; shape: number; onLost: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ now: 1, draw: "1" }), [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const sheets = list.current!.children, view = list.current!.closest<HTMLElement>(".fl-view")!;
    /** The last page that starts at or above this height. */
    const pageAt = (height: number) => {
      let low = 0, high = file.pages - 1;
      while (low < high) { const middle = (low + high + 1) >> 1; if ((sheets[middle] as HTMLElement).offsetTop <= height) low = middle; else high = middle - 1; }
      return low + 1;
    };
    const look = () => {
      const top = view.scrollTop, height = view.clientHeight, foot = top > 0 && top + height >= view.scrollHeight - 2;
      const draw = pagesToDraw(pageAt(top), pageAt(top + height), file.pages).join(" "), now = foot ? file.pages : pageAt(top + height / 3);
      setPlace(before => (before.now === now && before.draw === draw ? before : { now, draw }));
    };
    const measure = () => { setWidth((sheets[0] as HTMLElement).clientWidth); look(); };
    let frame = 0, later: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(look); };
    // While the edge of the panel is dragged, the drawn pages stretch; they are drawn again once it rests.
    const sizes = new ResizeObserver(() => { clearTimeout(later); later = setTimeout(measure, 150); });
    measure();
    sizes.observe(view);
    view.addEventListener("scroll", onScroll, { passive: true });
    return () => { sizes.disconnect(); view.removeEventListener("scroll", onScroll); cancelAnimationFrame(frame); clearTimeout(later); };
  }, [file]);
  const draw = new Set(place.draw.split(" ").map(Number));
  return (
    <div className="fl-pdf" data-testid="workspace-pdf-preview">
      <div ref={list}>{Array.from({ length: file.pages }, (_, index) => <Sheet key={index} file={file} number={index + 1} shape={shape} width={draw.has(index + 1) ? width : 0} onLost={onLost} />)}</div>
      {/* Each page says its own number; this one is for the eye. */}
      <p aria-hidden="true" className="fl-pdf-at">{t("workspacePane.pdfPage", { page: place.now.toLocaleString(), pages: file.pages.toLocaleString() })}</p>
    </div>
  );
}

/** One page. Without a width it is an empty sheet that keeps its place. */
function Sheet({ file, number, shape, width, onLost }: { file: PdfFile; number: number; shape: number; width: number; onLost: () => void }) {
  const [own, setOwn] = useState<number | null>(null), [drawn, setDrawn] = useState<PdfDrawing | "failed" | null>(null);
  const paper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!width) { setDrawn(null); return; }
    const controller = new AbortController();
    const live = () => !controller.signal.aborted;
    void (async () => {
      try {
        const page = await within(file.page(number));
        if (!live()) return;
        setOwn(page.width / page.height);
        const next = await page.draw(width, controller.signal);
        if (next && live()) setDrawn(next);
      } catch (error) {
        if (live()) { if (error instanceof TookTooLong) onLost(); else setDrawn("failed"); }
      }
    })();
    return () => controller.abort();
  }, [file, number, width, onLost]);
  const parts = drawn && drawn !== "failed" ? drawn : null;
  useLayoutEffect(() => { paper.current?.replaceChildren(...(parts ? [parts.canvas, parts.text] : [])); }, [parts]);
  return (
    <section role="group" aria-label={t("workspacePane.pdfPage", { page: number.toLocaleString(), pages: file.pages.toLocaleString() })} data-drawn={parts ? "true" : undefined} style={{ aspectRatio: String(own ?? shape) }}>
      <div ref={paper} />
      {drawn === "failed" && <p role="alert">{t("workspacePane.pdfPageFailed")}</p>}
      {parts?.links.map((link, index) => <a key={index} href={link.url} target="_blank" rel="noreferrer" title={link.url} aria-label={link.url} style={{ left: `${link.left}%`, top: `${link.top}%`, width: `${link.width}%`, height: `${link.height}%` }} />)}
    </section>
  );
}
