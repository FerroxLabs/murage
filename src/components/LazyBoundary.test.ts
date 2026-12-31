// M7: a lazy panel whose chunk fails a second time inside chunk-reload's
// minute used to reach RootErrorBoundary and take the whole app down. Each
// lazy surface now has its own boundary with a retry that imports afresh.
import { readFileSync } from "node:fs";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LAZY_RETRY_TEXT, LazyBoundary, PANEL_ERROR_RETRY, PANEL_ERROR_TEXT, isChunkLoadError, retryableLazy } from "./LazyBoundary";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ surface: "remote", composio: { configured: false } })));
});
afterEach(() => vi.unstubAllGlobals());

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

describe("retryableLazy", () => {
  it("keeps one component identity, and a retry imports the chunk again", () => {
    const load = vi.fn(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));
    const panel = retryableLazy(load as unknown as () => Promise<{ default: (props: { a: number }) => null }>);
    const first = panel.Component({ a: 1 }) as ReactElement;
    expect(isValidElement(first)).toBe(true);
    panel.retry();
    const second = panel.Component({ a: 1 }) as ReactElement;
    // a fresh React.lazy: the old one would replay its rejection forever
    expect(second.type).not.toBe(first.type);
    expect(second.props).toEqual({ a: 1 });
  });
});

describe("LazyBoundary", () => {
  const boundary = (props: Partial<ConstructorParameters<typeof LazyBoundary>[0]> = {}) => {
    const onRetry = vi.fn();
    const instance = new LazyBoundary({ children: createElement("span", null, "panel"), onRetry, ...props });
    instance.setState = ((update: object) => { instance.state = { ...instance.state, ...update }; }) as never;
    return { instance, onRetry };
  };

  it("shows the panel until a load fails, then only the retry, which reloads the app", async () => {
    const reload = vi.fn();
    const { instance, onRetry } = boundary({ reload });
    expect(renderToStaticMarkup(instance.render() as ReactElement)).toBe("<span>panel</span>");
    const chunk = new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:8799/assets/SettingsModal-abc.js");
    instance.state = { ...instance.state, ...LazyBoundary.getDerivedStateFromError(chunk) };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    instance.componentDidCatch(chunk);
    expect(onRetry).toHaveBeenCalledOnce();
    const html = renderToStaticMarkup(instance.render() as ReactElement);
    expect(LAZY_RETRY_TEXT).toBe("Couldn't open this. Tap to retry.");
    expect(html).toContain("This page didn&#x27;t open");
    expect(html).toContain(">Try again</button>");
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("panel");
    // Chromium caches a failed import() in the module map: only a new
    // document fetches the chunk again (verification f5).
    await instance.retry();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("checks the link but skips the automatic once-a-minute guard on a tap", async () => {
    const reload = vi.fn();
    const { instance } = boundary({ reload });
    vi.stubGlobal("sessionStorage", { getItem: () => String(Date.now()) });
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("disconnected"));
    await instance.retry();
    expect(reload).not.toHaveBeenCalled();
    await instance.retry();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers Close when the panel can be dismissed, so a dead network is not a trap", () => {
    const onDismiss = vi.fn();
    const { instance } = boundary({ onDismiss });
    instance.state = { failed: true, broken: false };
    const html = renderToStaticMarkup(instance.render() as ReactElement);
    expect(html).toContain("Close");
    const inline = boundary({ inline: true }).instance;
    inline.state = { failed: true, broken: false };
    expect(renderToStaticMarkup(inline.render() as ReactElement)).not.toContain("fixed inset-0");
  });
});

// SETTINGS-P-LAZY-FAILURE-1019 section 1: an inline load failure the owner can
// close shows Close beside Retry, as the render-error branch always has; one
// nobody can close (a card in a list) keeps Retry alone.
type Button = ReactElement<{ onClick?: () => void; children?: unknown }>;
const buttons = (node: unknown): Button[] => {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: unknown }>;
  if (typeof element.type === "function") return Object.values(element.props).flatMap(buttons);
  return [...(element.type === "button" ? [element as Button] : []), ...buttons(element.props.children)];
};
const closeButton = (node: unknown) => buttons(node).find((button) => button.props.children === "Close");

describe("an inline load failure", () => {
  const chunk = new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:8799/assets/ModelPickerDialog-abc.js");
  const failed = (props: Partial<ConstructorParameters<typeof LazyBoundary>[0]> = {}) => {
    const instance = new LazyBoundary({ children: createElement("span", null, "panel"), onRetry: vi.fn(), inline: true, ...props });
    instance.state = { ...instance.state, ...LazyBoundary.getDerivedStateFromError(chunk) };
    return instance;
  };

  it("shows Retry and Close when it can be dismissed, and Close calls onDismiss without a reload", async () => {
    const onDismiss = vi.fn(), reload = vi.fn();
    const instance = failed({ onDismiss, reload });
    const tree = instance.render();
    const html = renderToStaticMarkup(tree as ReactElement);
    expect(html).toContain("This didn&#x27;t open");
    expect(html).toContain(">Try again</button>");
    expect(html).toContain('role="alert"');
    expect(html).toMatch(/>Close<\/button>/);
    expect(html).not.toContain("fixed inset-0");
    closeButton(tree)!.props.onClick!();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    await instance.retry();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps Retry alone when nothing can dismiss it", () => {
    const html = renderToStaticMarkup(failed().render() as ReactElement);
    expect(html).toContain("This didn&#x27;t open");
    expect(html).toContain(">Try again</button>");
    expect(html).not.toContain("Close");
  });

  it("draws Close inside the surface's own frame", () => {
    const onDismiss = vi.fn();
    const tree = failed({ onDismiss, frame: (alert) => createElement("section", { "data-test-frame": "" }, alert) }).render();
    const html = renderToStaticMarkup(tree as ReactElement);
    expect(html.startsWith("<section data-test-frame")).toBe(true);
    expect(html.indexOf(">Close</button>")).toBeLessThan(html.indexOf("</section>"));
    closeButton(tree)!.props.onClick!();
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});

// 0.1.60 audit L1: any render error was treated as a failed chunk load, and
// its "retry" reloaded the whole window (ending a live call).
describe("a panel that throws while rendering is not a failed load", () => {
  it("knows a chunk-load failure in each engine's words, and nothing else", () => {
    for (const message of ["Failed to fetch dynamically imported module: https://x/a.js", "error loading dynamically imported module: https://x/a.js", "Importing a module script failed.", "Unable to preload CSS for /assets/a.css"])
      expect(isChunkLoadError(new TypeError(message)), message).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error("x"), { name: "ChunkLoadError" }))).toBe(true);
    for (const error of [new TypeError("Cannot read properties of undefined (reading 'map')"), new Error("chunk"), null, undefined, "Failed"])
      expect(isChunkLoadError(error), String(error)).toBe(false);
  });

  it("stays in the panel, never reloads, and Try again draws only the panel again", () => {
    const reload = vi.fn(), onRetry = vi.fn(), onDismiss = vi.fn();
    const instance = new LazyBoundary({ children: createElement("span", null, "panel"), onRetry, onDismiss, reload });
    instance.setState = ((update: object) => { instance.state = { ...instance.state, ...update }; }) as never;
    const bug = new TypeError("Cannot read properties of undefined (reading 'map')");
    instance.state = { ...instance.state, ...LazyBoundary.getDerivedStateFromError(bug) };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    instance.componentDidCatch(bug);
    expect(error).toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(instance.render() as ReactElement);
    expect(html).toContain("This page didn&#x27;t open");
    expect(html).toContain("Nothing was changed.");
    expect(html).toContain(PANEL_ERROR_RETRY);
    expect(html).toContain("Close");
    expect(html).not.toContain(LAZY_RETRY_TEXT.slice(0, 10));
    expect(PANEL_ERROR_TEXT).not.toMatch(/Cannot read|undefined/);
    instance.renderAgain();
    expect(renderToStaticMarkup(instance.render() as ReactElement)).toBe("<span>panel</span>");
    expect(reload).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

it("wraps every lazy surface: Settings, BotSettings, ComputerPanel, the calls and the editor", () => {
  const app = read("../App.tsx");
  for (const [chunk, close, name, covers] of [["BotSettings", "toggleSettings", "bot-settings", "always"], ["Computer", "toggleComputer", "computer", "while-loading"], ["Settings", "toggleAppSettings", "settings", "always"]]) {
    const tag = app.split(`<LazyOverlay name="${name}"`)[1]?.split("\n")[0] ?? "";
    expect(tag).toContain(`kind="window" covers="${covers}"`);
    expect(tag).toContain(`onRetry={${chunk}.retry} onDismiss={() => dispatch({ type: "${close}", open: false })}`);
  }
  expect(app).toContain('<LazyOverlay name="settings-page" kind="page" covers="while-loading" opener={settingsSession.current} onRetry={Settings.retry} onDismiss={closeSettingsPage}>');
  expect(app).not.toMatch(/\blazy\(/);
  const calls = read("./CallControls.tsx");
  // Close on a call screen ends the call it belongs to (and only that one)
  expect(calls).toContain('<LazyOverlay name="call" kind="dialog" covers="while-loading" onRetry={CallChunk.retry} onDismiss={() => endCall(bot.id)}>');
  expect(calls).toContain('<LazyOverlay name="group-call" kind="dialog" covers="while-loading" onRetry={GroupCallChunk.retry} onDismiss={() => endCall(group.id)}>');
  expect(calls).not.toMatch(/\blazy\(/);
  const pane = read("./WorkspacePane.tsx");
  expect(pane).toContain("<LazyBoundary inline onRetry={Editor.retry}>");
  expect(pane).not.toMatch(/\blazy\(/);
});

it("a failed call screen's Close ends that call, and leaves a newer one alone", async () => {
  vi.stubGlobal("window", { muragebox: { speechStop: vi.fn(async () => {}) } });
  const call = await import("../lib/call");
  const onDismiss = (id: string) => () => call.endCall(id);
  call.startCall("bot-1");
  const instance = new LazyBoundary({ children: null, onRetry: vi.fn(), onDismiss: onDismiss("bot-1") });
  instance.state = { failed: true, broken: false };
  closeButton(instance.render())!.props.onClick!();
  expect(call.currentCall()).toBeNull();
  call.startCall("bot-2");
  onDismiss("bot-1")();
  expect(call.currentCall()).toBe("bot-2");
  call.endCall();
  vi.unstubAllGlobals();
});
