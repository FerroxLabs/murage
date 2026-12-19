// B11a R-BIND (_small/DESIGN-SCREENBIND-1026.md r1 + fold F-C1/F-H1/FABLE M1/L7): a screen call reaches the driver only
// when the server has established, from its own fresh list_windows read, every window the call can touch, and none
// of them is a browser or Murage. Every driver tool name is in exactly one class; any other name is X (never sent).

// get_accessibility_tree is not here: at the pinned driver it takes no window or pid (0.73.7 input schema: session only) and
// answers for the whole desktop, so like get_desktop_state it is X (design: a tool with no window argument moves to X).
const WINDOW_TOOLS = ["click", "double_click", "right_click", "drag", "scroll", "set_value", "invoke_menu", "get_window_state",
  "zoom", "bring_to_front", "set_window_frame"] as const;
const PID_TOOLS = ["type_text", "press_key", "hotkey"] as const;
const APP_TOOLS = ["launch_app", "kill_app"] as const;
const LIST_TOOLS = ["list_windows", "list_apps"] as const;
const FREE_TOOLS = ["start_session", "end_session", "get_session", "list_sessions", "check_permissions", "get_screen_size",
  "get_cursor_position", "move_cursor", "health_report", "set_agent_cursor_enabled", "set_agent_cursor_motion",
  "get_agent_cursor_state", "set_agent_cursor_theme", "set_agent_cursor_badge"] as const;

export type ScreenClass = "window" | "pid" | "app" | "list" | "free" | "never";

export function screenClass(name: string): ScreenClass {
  if ((WINDOW_TOOLS as readonly string[]).includes(name)) return "window";
  if ((PID_TOOLS as readonly string[]).includes(name)) return "pid";
  if ((APP_TOOLS as readonly string[]).includes(name)) return "app";
  if ((LIST_TOOLS as readonly string[]).includes(name)) return "list";
  if ((FREE_TOOLS as readonly string[]).includes(name)) return "free";
  return "never";
}

export const SCREEN_UNKNOWN_TEXT = "That window could not be identified, so nothing was done on the screen. Read one app window, then act on that window.";

// Closed list, not a setting: browsers by bundle id prefix and by app or executable name, plus Murage's own window
// (fold F-H1: by identity, never by pid, since the server runs in a utility process).
// A bundle id that ends in a browser word (org.gnome.Epiphany, org.kde.falkon) is caught by the word, so it is not listed twice.
const BROWSER_BUNDLES = ["com.google.chrome", "org.chromium.", "com.microsoft.edge", "com.brave.browser", "company.thebrowser.",
  "com.vivaldi.", "com.operasoftware.", "org.mozilla.", "com.apple.safari", "com.murage.app"];
const BROWSER_WORDS = ["google chrome", "chrome", "chromium", "msedge", "microsoft edge", "microsoft-edge", "brave", "vivaldi", "opera",
  "firefox", "safari", "epiphany", "gnome web", "web browser", "falkon", "konqueror", "qutebrowser", "librewolf", "tor browser",
  "torbrowser", "mullvad browser", "mullvadbrowser", "murage", "x-www-browser", "gnome-www-browser", "www-browser", "sensible-browser"];
const BROWSER_NAME = new RegExp(`(?:^|[^a-z])(?:${BROWSER_WORDS.join("|")})(?:$|[^a-z])|^arc(?:\\.exe)?$|^web$`, "iu");

export type WindowRow = { pid: number; windowId: number; identity: string };

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The read's rows, or null when the reply cannot be read (P2: then nothing is sent). A row without integer pid and
 * window id and an app identity makes the whole read unusable. */
export function windowRows(result: unknown): WindowRow[] | null {
  const reply = result as { isError?: unknown; structuredContent?: { windows?: unknown }; content?: { type?: unknown; text?: unknown }[] } | null;
  if (!reply || typeof reply !== "object" || reply.isError === true) return null;
  let rows: unknown = reply.structuredContent?.windows;
  if (!Array.isArray(rows)) {
    const part = Array.isArray(reply.content) ? reply.content.find(item => item?.type === "text" && typeof item.text === "string") : undefined;
    try { const parsed = JSON.parse(String(part?.text)); rows = Array.isArray(parsed) ? parsed : parsed?.windows; } catch { return null; }
  }
  if (!Array.isArray(rows)) return null;
  const out: WindowRow[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const identity = text(row?.bundle_id) ?? text(row?.app_name);
    if (!Number.isInteger(row?.pid) || !Number.isInteger(row?.window_id) || !identity) return null;
    out.push({ pid: row.pid as number, windowId: row.window_id as number, identity: [text(row.bundle_id), text(row.app_name)].filter(Boolean).join(" ") });
  }
  return out;
}

export function isBrowserIdentity(identity: string): boolean {
  const lower = identity.toLowerCase();
  return BROWSER_BUNDLES.some(prefix => lower.split(/\s+/u).some(word => word === prefix.replace(/\.$/u, "") || word.startsWith(prefix))) || BROWSER_NAME.test(lower);
}

export type ScreenVerdict = "send" | "browser" | "unknown";

// At the pinned driver click, drag, scroll, type_text, press_key, hotkey and move_cursor also take a per-call `target` (a window
// by pid and window_id, or the desktop) and `scope: "desktop"`; either can move the call off the window the read checked. A target
// is sent only as a window with exactly those keys, and only when it names that same window (judgeWithRead).
const windowTarget = (value: unknown): value is { kind: "window"; window_id: number; pid?: number } => {
  const target = value as Record<string, unknown> | null;
  return !!target && typeof target === "object" && !Array.isArray(target) && target.kind === "window" && Number.isInteger(target.window_id)
    && (target.pid === undefined || Number.isInteger(target.pid)) && Object.keys(target).every(key => ["kind", "pid", "window_id"].includes(key));
};

/** Decide from the arguments whether a fresh window read is required. */
export function judgeWithoutRead(name: string, args: Record<string, unknown>): ScreenVerdict | "read" {
  const kind = screenClass(name);
  if (kind === "never") return "unknown";
  // Before the free tools: move_cursor with scope "desktop" moves the real OS pointer (0.73.7 schema).
  if (args.scope !== undefined && args.scope !== "window") return "unknown";
  // coordinate_frame "desktop" with a pid or window id means the same as scope "desktop" (0.73.7 schema).
  if (args.coordinate_frame !== undefined && args.coordinate_frame !== "window") return "unknown";
  // start_session's capture_scope is a session-wide frame (0.73.7 schema, deprecated); only "window" may be stored.
  if (args.capture_scope !== undefined && args.capture_scope !== "window") return "unknown";
  // get_window_state's screenshot_out_file makes the driver write a file at a path the bot names (0.73.7 schema).
  if (args.screenshot_out_file !== undefined) return "unknown";
  if (kind === "free" || kind === "list") return args.target === undefined ? "send" : "unknown";
  if (args.target !== undefined && !windowTarget(args.target)) return "unknown";
  if (kind === "app") {
    if (args.urls !== undefined && !(Array.isArray(args.urls) && args.urls.length === 0)) return "browser";
    // At the pinned driver launch_path is run by the system shell, a name that is a URL or file path goes to xdg-open, and
    // additional_arguments reach the process: each can open the owner's browser at an address, so a launch carries no argument.
    if (args.additional_arguments !== undefined && !(Array.isArray(args.additional_arguments) && args.additional_arguments.length === 0)) return "unknown";
    if (args.launch_path !== undefined && !/^[^\s;|&$`<>()'"\\*?~{}[\]!#]+$/u.test(String(args.launch_path))) return "unknown";
    if (args.name !== undefined && /[/\\:]/u.test(String(args.name))) return "unknown";
    const named = [args.name, args.bundle_id, args.launch_path, args.app_name].map(text).filter((value): value is string => !!value);
    // The driver matches a launch name against any unambiguous part of an app's display name (pinned 0.73.7), so a part of a browser's name is a browser.
    if (text(args.name) && BROWSER_WORDS.some(word => word.includes(text(args.name)!.toLowerCase()))) return "browser";
    if (named.some(value => isBrowserIdentity(value) || /:\/\//u.test(value))) return "browser";
    // A name cannot establish the identity of a separately supplied process.
    if (args.pid !== undefined) return Number.isInteger(args.pid) ? "read" : "unknown";
    return named.length === 0 ? "unknown" : "send";
  }
  if (kind === "window") return Number.isInteger(args.window_id) ? "read" : "unknown";
  return Number.isInteger(args.pid) ? "read" : "unknown";
}

const onRow = (target: unknown, row: WindowRow) => windowTarget(target) && target.window_id === row.windowId && (target.pid === undefined || target.pid === row.pid);

/** Judged on the server's own read only: never on the bot's words or an earlier reply. */
export function judgeWithRead(name: string, args: Record<string, unknown>, rows: WindowRow[] | null): ScreenVerdict {
  if (!rows) return "unknown";
  const kind = screenClass(name);
  if (kind === "window") {
    const row = rows.find(item => item.windowId === args.window_id);
    if (!row || (args.pid !== undefined && row.pid !== args.pid)) return "unknown";
    if (args.target !== undefined && !onRow(args.target, row)) return "unknown";
    return isBrowserIdentity(row.identity) ? "browser" : "send";
  }
  const owned = rows.filter(item => item.pid === args.pid);
  if (owned.length === 0) return "unknown";
  // A window id or target on a process call must be one of that process's windows in the read.
  if (args.window_id !== undefined && !owned.some(item => item.windowId === args.window_id)) return "unknown";
  if (args.target !== undefined && !owned.some(item => onRow(args.target, item))) return "unknown";
  return owned.some(item => isBrowserIdentity(item.identity)) ? "browser" : "send";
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
