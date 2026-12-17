export const SCREEN_UNKNOWN_TEXT = "That window could not be identified, so nothing was done on the screen. Read one app window, then act on that window.";

// Closed list, not a setting: browsers by bundle id prefix and by app or executable name, plus Murage's own window
// (fold F-H1: by identity, never by pid, since the server runs in a utility process).
const BROWSER_BUNDLES = ["com.google.chrome", "org.chromium.", "com.microsoft.edgemac", "com.brave.browser", "company.thebrowser.",
  "com.vivaldi.", "com.operasoftware.", "org.mozilla.", "com.apple.safari", "com.murage.app"];
const BROWSER_NAME = /(?:^|[^a-z])(?:google chrome|chrome|chromium|msedge|microsoft edge|brave|vivaldi|opera|firefox|safari|murage)(?:$|[^a-z])|^arc(?:\.exe)?$/iu;

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

function isBrowserIdentity(identity: string): boolean {
  const lower = identity.toLowerCase();
  return BROWSER_BUNDLES.some(prefix => lower.split(/\s+/u).some(word => word === prefix.replace(/\.$/u, "") || word.startsWith(prefix))) || BROWSER_NAME.test(lower);
}

/** L: browser and Murage rows never reach the bot (a tab title is page text). null = the reply cannot be filtered. */
export function withoutBrowserRows(result: unknown): unknown | null {
  const reply = result as { isError?: unknown; structuredContent?: Record<string, unknown>; content?: unknown[] } | null;
  if (!reply || typeof reply !== "object") return null;
  // A list error's text may carry a window or tab title, so it is refused like an unreadable reply.
  if (reply.isError === true) return null;
  const keep = (row: Record<string, unknown>) => {
    const identity = [text(row?.bundle_id), text(row?.app_name), text(row?.name)].filter(Boolean).join(" ");
    return !!identity && !isBrowserIdentity(identity);
  };
  const filterList = (value: unknown) => {
    if (Array.isArray(value)) return value.filter(keep);
    if (value && typeof value === "object") {
      // Only the filtered windows/apps lists reach the bot; any other key may carry a browser row or
      // title, and an object with neither list is a shape the filter cannot read (refused).
      const keys = ["windows", "apps"].filter(key => Array.isArray((value as Record<string, unknown>)[key]));
      if (keys.length === 0) return null;
      return Object.fromEntries(keys.map(key => [key, ((value as Record<string, unknown>)[key] as Record<string, unknown>[]).filter(keep)]));
    }
    return null;
  };
  const content: unknown[] = [];
  for (const part of Array.isArray(reply.content) ? reply.content : []) {
    const item = part as { type?: unknown; text?: unknown };
    if (item?.type !== "text") return null;
    let parsed: unknown;
    try { parsed = JSON.parse(String(item.text)); } catch { return null; }
    const filtered = filterList(parsed);
    if (filtered === null) return null;
    content.push({ type: "text", text: JSON.stringify(filtered) });
  }
  const structured = reply.structuredContent === undefined ? undefined : filterList(reply.structuredContent);
  if (reply.structuredContent !== undefined && structured === null) return null;
  // Only the filtered parts are answered: any other key on the reply never reaches the bot.
  return { content, ...(structured === undefined ? {} : { structuredContent: structured }) };
}
