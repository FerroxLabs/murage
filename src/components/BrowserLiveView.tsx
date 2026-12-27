import { useEffect, useRef } from "react";
import { paletteShortcut } from "@/lib/app-events";
import { shortcutIsFree } from "@/lib/escape-layer";
export type LiveBrowserFrame = { generation: number; seq: number; data: string; width: number; height: number };
export function BrowserLiveView({ frame, generation, held, onInput }: { frame: LiveBrowserFrame | null; generation: number; held: boolean; onInput: (event: Record<string, unknown>) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const current = useRef({ generation, seq: frame?.seq });
  current.current = { generation, seq: frame?.seq };
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    target.getContext("2d")?.clearRect(0, 0, target.width, target.height);
    if (!frame || frame.generation !== generation) return;
    let alive = true;
    const image = new Image();
    image.onload = () => {
      if (!alive || current.current.generation !== frame.generation || current.current.seq !== frame.seq) return;
      target.width = image.naturalWidth; target.height = image.naturalHeight;
      target.getContext("2d")?.drawImage(image, 0, 0);
    };
    image.src = `data:image/jpeg;base64,${frame.data}`;
    return () => { alive = false; image.onload = null; };
  }, [frame, generation]);
  const pointer = (event: React.PointerEvent<HTMLCanvasElement>, eventType: string) => {
    if (!held) return;
    event.preventDefault();
    const el = event.currentTarget; const bounds = el.getBoundingClientRect();
    if (eventType === "mousePressed") { el.focus(); el.setPointerCapture(event.pointerId); }
    onInput({ type: "input_mouse", eventType, x: (event.clientX - bounds.left) * el.width / bounds.width, y: (event.clientY - bounds.top) * el.height / bounds.height, button: event.button === 2 ? "right" : "left", clickCount: 1 });
  };
  /** Keys the page was told are down. It hears a release only for these: not for the Escape that closed Help before the focus came back. */
  const down = useRef(new Set<string>());
  /** The one place that decides whether a key is the page's. */
  const key = (event: React.KeyboardEvent, eventType: string) => {
    if (!held || event.key === "Tab" && !event.ctrlKey) return;
    const native = event.nativeEvent, code = event.code || event.key;
    // Not the page's: a key Murage used already (Help), one an input method holds, and every key while Murage's search or a window
    // is open over the page. That counts from the moment it opens: while it loads, the focus is still here.
    if (eventType === "keyUp" ? !down.current.delete(code) : !shortcutIsFree(native, document)) return;
    const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
    const input = { type: "input_keyboard", eventType, key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers, ...(eventType === "keyDown" && (event.key.length === 1 || event.key === "Enter") && !event.ctrlKey && !event.metaKey ? { text: event.key === "Enter" ? "\r" : event.key } : {}) };
    const forward = () => { native.preventDefault(); if (eventType === "keyDown") down.current.add(code); onInput(input); };
    if (eventType === "keyUp" || !paletteShortcut(native)) return forward();
    // Murage's search listens on the window, after this handler: the page gets the key only if nobody there used it.
    window.addEventListener("keydown", late => { if (late === native && !late.defaultPrevented) forward(); }, { once: true });
  };
  return <canvas ref={canvas} width={1280} height={800} tabIndex={held ? 0 : -1} data-typing={held || undefined} aria-label={held ? "Browser page. Type to interact; Tab leaves the page." : "Live browser preview"} className="block w-full rounded-xl bg-inset outline-none focus-visible:ring-2 focus-visible:ring-accent" style={{ touchAction: held ? "none" : "auto", aspectRatio: frame ? `${frame.width}/${frame.height}` : "16/10" }} onPointerDown={e => pointer(e, "mousePressed")} onPointerMove={e => { if (e.buttons) pointer(e,"mouseMoved"); }} onPointerUp={e => pointer(e, "mouseReleased")} onKeyDown={e => key(e, "keyDown")} onKeyUp={e => key(e, "keyUp")} onContextMenu={e => { if (held) e.preventDefault(); }} onWheel={event => {
    if (!held) return;
    const el = event.currentTarget, bounds = el.getBoundingClientRect();
    onInput({ type: "input_mouse", eventType: "mouseWheel", x: (event.clientX - bounds.left) * el.width / bounds.width, y: (event.clientY - bounds.top) * el.height / bounds.height, deltaX: event.deltaX, deltaY: event.deltaY });
  }} />;
}
