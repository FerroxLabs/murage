import { isChunkLoadError } from "../components/LazyBoundary";
import { readOnline } from "./first-run";
import { BUILD_COMMIT } from "./source-code";

const styles = new Map<string, Promise<void>>();
const loadedScripts = new Set<string>();
const retries = new Map<string, number>();
const missingAsset = Symbol();
const requestOptions = { mode: "same-origin", cache: "no-cache" } as const;

async function checkForMissingAsset(response: Response): Promise<void> {
  if (response.status === 404 || response.status === 410) throw missingAsset;
  // The packaged server can return its HTML shell at a vanished asset URL.
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html") || !BUILD_COMMIT) return;
  const version = await fetch(import.meta.env.BASE_URL + "build-commit.json", { ...requestOptions, cache: "no-store" });
  if (!version.ok) return;
  const { commit } = await version.json();
  if (typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit) && commit !== BUILD_COMMIT) throw missingAsset;
}

async function fetchScript(href: string): Promise<void> {
  // Keep failed responses out of the browser's module and preload caches.
  const response = await fetch(href, requestOptions);
  await checkForMissingAsset(response);
  if (!response.ok || !/javascript|ecmascript/i.test(response.headers.get("content-type") ?? "")) throw new Error();
  await response.arrayBuffer();
}

function loadStyle(href: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.crossOrigin = "";
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      reject();
    };
    document.head.append(link);
  }).catch(async () => {
    await checkForMissingAsset(await fetch(href, requestOptions));
    throw new Error();
  });
}

function preload(href: string): Promise<void> | undefined {
  const css = href.endsWith(".css");
  if (!css && loadedScripts.has(href)) return;
  const existing = styles.get(href);
  if (existing) return existing;
  const ready = (css ? loadStyle(href) : fetchScript(href)).catch(cause => {
    styles.delete(href);
    throw Object.assign(new Error(`Could not load ${href}`, { cause }), { name: "ChunkLoadError" });
  });
  if (css) styles.set(href, ready);
  return ready;
}

function reportFailure(error: unknown, missingChatChunk: boolean): void {
  const event = new Event("vite:preloadError", { cancelable: true });
  window.dispatchEvent(Object.assign(event, { payload: error, missingChatChunk, retryInChat: readOnline() && !missingChatChunk }));
}

async function checkFailedScript(url: string, deps: string[], started: number, error: unknown): Promise<void> {
  const missing = [url, ...deps].some(href => performance.getEntriesByName(href, "resource").some(entry => {
    const { responseStatus } = entry as PerformanceResourceTiming;
    return entry.startTime >= started && (responseStatus === 404 || responseStatus === 410);
  }));
  if (missing) {
    reportFailure(error, true);
    return;
  }
  // An engine may omit the script response status from resource timing.
  try {
    await checkForMissingAsset(await fetch(url, requestOptions));
  } catch (cause) {
    if (cause === missingAsset) reportFailure(error, true);
  }
}

// Vite supplies the emitted card and its transitive static dependencies.
export async function __vitePreload<T>(
  load: (retry: (path: string) => Promise<unknown> | undefined) => Promise<T>,
  deps: string[] | undefined,
  importerUrl: string,
): Promise<T> {
  const hrefs = deps?.map(dep => new URL(dep, importerUrl).href) ?? [];
  let script: { href: string; url: string; attempt: number; started: number } | undefined;
  try {
    await Promise.all(hrefs.map(preload));
    const module = await load(path => {
      const href = new URL(path, importerUrl).href;
      const attempt = retries.get(href) ?? 0;
      const url = attempt ? href + "?retry=" + attempt : href;
      script = { href, url, attempt, started: performance.now() };
      if (attempt) return import(/* @vite-ignore */ url);
    });
    for (const href of hrefs) if (!href.endsWith(".css")) loadedScripts.add(href);
    return module;
  } catch (error) {
    reportFailure(error, (error as Error | undefined)?.cause === missingAsset);
    if (script && isChunkLoadError(error)) {
      const { href, url, attempt, started } = script;
      // Chromium retains rejected import URLs for the life of the document.
      if ((retries.get(href) ?? 0) === attempt) retries.set(href, attempt + 1);
      if (readOnline()) void checkFailedScript(url, hrefs, started, error);
    }
    throw error;
  }
}
