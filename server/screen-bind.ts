// B11a R-BIND (_small/DESIGN-SCREENBIND-1026.md r1 + fold F-C1/F-H1/FABLE M1/L7): a screen call reaches the driver only
// when the server has established, from its own fresh list_windows read, every window the call can touch, and the turn may use
// each of them (screenVerdict): a browser window is the fallback for a turn whose browser cannot do it, Murage's own is never open. Every driver tool name is in exactly one class; any other name is X (never sent).

import { browserEngineDown, browserStartFailed } from "./browser-engine-error.ts";
import { BROWSER_TAB_CLOSED } from "./browser-lock.ts";

// get_accessibility_tree is not here: 0.84.1 no longer serves it, and in older drivers it takes no window or pid and
// answers for the whole desktop, so like get_desktop_state it is X (design: a tool with no window argument moves to X).
const WINDOW_TOOLS = ["click", "double_click", "right_click", "drag", "scroll", "set_value", "invoke_menu", "get_window_state",
  "zoom", "bring_to_front", "set_window_frame"] as const;
const PID_TOOLS = ["type_text", "press_key", "hotkey"] as const;
// Actions with an element_token argument in the pinned driver schema.
export const TOKEN_TOOLS = new Set(["click", "double_click", "right_click", "scroll", "set_value", ...PID_TOOLS]);
const APP_TOOLS = ["launch_app", "kill_app"] as const;
const LIST_TOOLS = ["list_windows", "list_apps"] as const;
const FREE_TOOLS = ["start_session", "end_session", "get_session", "list_sessions", "check_permissions", "get_screen_size",
  "get_cursor_position", "move_cursor", "health_report", "set_agent_cursor_enabled", "set_agent_cursor_motion",
  "get_agent_cursor_state", "set_agent_cursor_theme", "set_agent_cursor_badge"] as const;

export type ScreenClass = "window" | "pid" | "app" | "list" | "free" | "never";

function sendsEnter(name: string, args: Record<string, unknown>): boolean {
  if (name === "type_text") return typeof args.text === "string" && /[\r\n]/u.test(args.text);
  const key = name === "hotkey" && Array.isArray(args.keys) ? args.keys.at(-1) : name === "press_key" ? args.key : undefined;
  return typeof key === "string" && /[\r\n]|(?:^|\+)\s*(?:(?:numpad|kp|vk)[ _-]?)?(?:enter|return)\s*$/iu.test(key);
}

/** One Windows turn. A value write can leave a different field focused in that window. */
export class WindowsBrowserInput {
  private writes: { pid: number; windowId: number }[] = [];

  retainOpenWindows(rows: WindowRow[]) {
    this.writes = this.writes.filter(write => rows.some(row => row.pid === write.pid && row.windowId === write.windowId));
  }

  prepare(name: string, args: Record<string, unknown>, rows: WindowRow[]): "refuse" | ((result: unknown) => void) | undefined {
    const row = rows.find(item => item.windowId === args.window_id);
    const pid = row?.pid ?? args.pid;
    const target = windowTarget(args.target) ? args.target.window_id : undefined;
    const pidOnly = args.window_id === undefined && target === undefined;
    const write = this.writes.find(item => item.pid === pid && (pidOnly || item.windowId === args.window_id || item.windowId === target));
    if (name === "set_value" && row) {
      // Replace before dispatch so a lost write reply or a late click reply cannot lift this hold.
      this.writes = this.writes.filter(item => item !== write);
      this.writes.push({ pid: row.pid, windowId: row.windowId });
      return;
    }
    if (!write) return;
    if (sendsEnter(name, args)) return "refuse";
    if (name === "click" && (args.button ?? "left") === "left" && args.delivery_mode === "foreground") {
      return result => {
        const reply = result as { isError?: boolean; error?: unknown; structuredContent?: { effect?: string; error?: unknown; delivery?: { mode?: string } } };
        const click = reply?.structuredContent;
        if (reply?.isError || reply?.error || click?.error) return;
        if (click?.delivery?.mode && click.delivery.mode !== "foreground") return;
        if (click?.effect === "confirmed" || click?.effect === "partial" || click?.effect === "unverifiable") {
          this.writes = this.writes.filter(item => item !== write);
        }
      };
    }
  }
}

export function screenClass(name: string): ScreenClass {
  if ((WINDOW_TOOLS as readonly string[]).includes(name)) return "window";
  if ((PID_TOOLS as readonly string[]).includes(name)) return "pid";
  if ((APP_TOOLS as readonly string[]).includes(name)) return "app";
  if ((LIST_TOOLS as readonly string[]).includes(name)) return "list";
  if ((FREE_TOOLS as readonly string[]).includes(name)) return "free";
  return "never";
}

export function screenInput(name: string): boolean {
  const kind = screenClass(name);
  return kind === "app" || kind === "pid" || (kind === "window" && name !== "get_window_state" && name !== "zoom")
    || name === "move_cursor" || name.startsWith("set_agent_cursor_");
}

export function screenTool(tool: { name?: unknown; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }) {
  const { inputSchema } = tool;
  const input = screenInput(String(tool.name));
  if (!input && !inputSchema?.properties) return tool;
  const { capture_scope, screenshot_out_file, ...properties } = inputSchema?.properties ?? {};
  for (const field of ["scope", "coordinate_frame"]) {
    if (field in properties) properties[field] = { type: "string", enum: ["window"] };
  }
  if (input) properties.screen_view = { type: "string", description: "For the first input after taking control, copy screen_view from a fresh get_window_state result or the window returned with a refused input. Decide again in a separate reply." };
  const required = inputSchema?.required?.filter(field => field !== "capture_scope" && field !== "screenshot_out_file");
  return { ...tool, inputSchema: { ...inputSchema, properties, ...(required && { required }) } };
}

function schemaTypes(schema: unknown): unknown[] {
  const { type, anyOf, oneOf } = (schema ?? {}) as { type?: unknown; anyOf?: unknown; oneOf?: unknown };
  if (type !== undefined) return Array.isArray(type) ? type : [type];
  const alternatives = anyOf ?? oneOf;
  if (!Array.isArray(alternatives)) return [undefined];
  return alternatives.flatMap(part => {
    const type = (part as { type?: unknown } | null)?.type;
    return Array.isArray(type) ? type : [type];
  });
}

/** Use only the tool's declared scalar types. An ambiguous schema leaves the input alone. */
export function decodeScreenArguments(args: Record<string, unknown>, schema: unknown): string | undefined {
  const properties = (schema as { properties?: Record<string, unknown> } | null)?.properties;
  if (!properties || !Object.hasOwn(schema as object, "properties")) return;
  for (const [field, value] of Object.entries(args)) {
    if (typeof value !== "string" || !Object.hasOwn(properties, field)) continue;
    const types = schemaTypes(properties[field]).filter(type => type !== "null");
    if (!types.length) continue;
    if (types.every(type => type === "boolean")) {
      if (value !== "true" && value !== "false") return field;
      args[field] = value === "true";
    } else if (types.every(type => type === "number" || type === "integer")) {
      const integer = !types.includes("number");
      const decimal = integer ? /^-?\d+(?:\.0+)?$/u : /^-?\d+(?:\.\d+)?$/u;
      if (!decimal.test(value)) return field;
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || (integer && !Number.isSafeInteger(parsed))) return field;
      args[field] = parsed;
    }
  }
}

export const SCREEN_UNKNOWN_TEXT = "That window could not be identified, so nothing was done on the screen. Read one app window, then act on that window.";
export const SCREEN_WINDOW_ID_TEXT = "window_id is missing: add the window_id from get_window_state.";
export const SCREEN_WINDOW_NUMBER_TEXT = "window_id must be the number from list_windows.";
export const SCREEN_WINDOW_MISMATCH_TEXT = "No open window has this window_id and pid. Call list_windows again.";
export const SCREEN_DESKTOP_TEXT = "Whole-desktop input isn't available here. Name a window.";

export type WindowKind = "app" | "browser" | "murage" | "unknown";
export type ScreenVerdict = "small" | "send" | "browser" | "owner-stopped" | "murage" | "unknown" | "window-mismatch";
/** The turn's browser as the server knows it. "working" (also one the owner holds or is asked about) and "owner-stopped" keep browser windows closed. */
export type TurnBrowserState = "none" | "not-connected" | "stopped" | "failed" | "working" | "owner-stopped";
export type ScreenTurn = { noLimits: boolean; browser: TurnBrowserState; route?: "own" | "own-with-chrome" | "my-chrome" | "waiting" };

/** SCREENWEB-1027, the one decision (owner, 26 Dec: computer use is the fallback when nothing else worked). A browser window is open at No
 * limits, and to any turn without a working browser. The owner's Stop of the chat's browser work closes it at every level until they write again
 * or press Start again. Murage's own window and one that could not be identified are never open. */
export function screenVerdict(turn: ScreenTurn, kind: WindowKind): ScreenVerdict {
  if (kind === "app") return "send";
  if (kind === "browser" && turn.browser === "owner-stopped") return "owner-stopped";
  return kind === "browser" && (turn.noLimits || turn.browser !== "working") ? "send" : kind;
}

export const SCREEN_BROWSER_TEXT = "This turn has a browser: do web pages with the agent_browser tools. If that browser breaks down or loses its connection, then the screen may take over.";
export const SCREEN_STOPPED_TEXT = "The owner stopped browser work in this chat, so nothing was done. Leave web pages alone, on the screen too, until the owner writes again or starts it again.";
export const SCREEN_MURAGE_TEXT = "That is Murage's own window. It is closed to the screen tools, so nothing was done.";
/** A driver web tool (never offered) called by a turn without a browser. */
export const SCREEN_NO_WEB_TOOL_TEXT = "That tool is not available here. This turn has no browser, so do web pages in a browser window with the screen tools: list the windows, then act on that window.";

// The only answers of a browser tool that open the screen: the browser itself broke down and nobody said no. Every other answer, also one this file
// does not know, leaves it closed: a card, a refusal, a page the owner holds, a pause, a stop, a page the browser protects, a wrong call.
const BROWSER_BROKE = new Set([
  "browser_not_started", "browser_not_running", // the bot's browser did not start, is not installed, or its connection was lost
  "browser_user_chrome_off", // the owner's Chrome is closed or cannot be reached
  "host_offline", "command_timeout", // Murage for Chrome: the connection was lost, or the page never answered
  "browser_extension_failed", // Murage for Chrome: the page or the element is gone or cannot be read (browser-extension-executor.ts failed)
]);
/** Whether what a browser call threw, or the result it returned, opens browser windows to the screen. */
export function opensScreen(answer: unknown): boolean {
  if (browserEngineDown(answer) || browserStartFailed(answer) || BROWSER_BROKE.has(String((answer as { code?: unknown } | null)?.code))) return true;
  // The bot's tab was closed and no new one could be opened (browser-native-relay.ts): said as a result, not thrown.
  const reply = answer as { isError?: unknown; content?: { text?: unknown }[] } | null;
  return reply?.isError === true && Array.isArray(reply.content) && reply.content[0]?.text === BROWSER_TAB_CLOSED;
}

// Closed lists, not a setting: browsers by bundle id prefix and by app or executable name, and Murage's own windows
// (fold F-H1: by identity, never by pid, since the server runs in a utility process).
// A bundle id that ends in a browser word (org.gnome.Epiphany, org.kde.falkon) is caught by the word, so it is not listed twice.
const BROWSER_BUNDLES = ["com.google.chrome", "org.chromium.", "com.microsoft.edge", "com.brave.browser", "company.thebrowser.",
  "com.vivaldi.", "com.operasoftware.", "org.mozilla.", "com.apple.safari"];
const BROWSER_WORDS = ["google chrome", "chrome", "chromium", "msedge", "microsoft edge", "microsoft-edge", "brave", "vivaldi", "opera",
  "firefox", "safari", "epiphany", "gnome web", "web browser", "falkon", "konqueror", "qutebrowser", "librewolf", "tor browser",
  "torbrowser", "mullvad browser", "mullvadbrowser", "x-www-browser", "gnome-www-browser", "www-browser", "sensible-browser"];
const BROWSER_NAME = new RegExp(`(?:^|[^a-z])(?:${BROWSER_WORDS.join("|")})(?:$|[^a-z])|^arc(?:\\.exe)?$|^web$`, "imu");
// Murage by its exact bundle or a whole name (app, helper, setup, versioned file, its macOS file dialog), so an app that merely mentions it is not Murage.
const MURAGE_NAME = /^com\.murage\.app(?:\.|$)|(?:^|[\\/])murage(?:[-_ ](?:helper|setup|\d).*)?(?:\.(?:exe|app|appimage))?$|\(murage\)$/imu;
// An identity holds one name per line, so a name that must stand alone (Arc, Web) is found beside a bundle id too.
const identityOf = (...names: unknown[]) => names.map(text).filter(Boolean).join("\n");

// Murage's own page in a browser: the app's exact document title (index.html), alone or as a browser writes it into its window title. Edge also puts
// the profile and the number of other tabs in between. A page that only mentions Murage ("Murage - Docs - Google Chrome") is not it.
const MURAGE_PAGE = /^murage(?: and \d+ more pages?)?(?: [-\u2013\u2014] (?:google chrome|chromium|brave|vivaldi|opera|mozilla firefox|safari|arc)(?:$| )| [-\u2013\u2014] (?:[^-\u2013\u2014]+ [-\u2013\u2014] )?microsoft\W+edge|$)/iu;

export type WindowRow = { pid: number; windowId: number; identity: string; title?: string; small?: boolean };
export type ScreenSnapshot = { id: string; window: WindowRow; session: unknown; inputSent?: true };

export function screenSnapshot(result: unknown, window: WindowRow, session: unknown): ScreenSnapshot | undefined {
  const reply = result as { isError?: boolean; error?: unknown; structuredContent?: unknown; content?: { type?: string; text?: string }[] } | null;
  if (!reply || reply.isError || reply.error) return;
  let state = reply.structuredContent;
  if (state === undefined && Array.isArray(reply.content)) {
    const part = reply.content.find(item => item?.type === "text");
    try { state = JSON.parse(part?.text ?? ""); } catch { return; }
  }
  const read = state as { snapshot_id?: unknown; window_id?: unknown; pid?: unknown; error?: unknown } | null;
  if (!read || read.error || read.window_id !== window.windowId || read.pid !== window.pid
      || typeof read.snapshot_id !== "string" || !/^s[0-9a-f]{8}$/u.test(read.snapshot_id)) return;
  return { id: read.snapshot_id, window, session };
}

export function snapshotForToken(looks: Iterable<ScreenSnapshot> | undefined, args: Record<string, unknown>): ScreenSnapshot | undefined {
  const id = typeof args.element_token === "string" && /^(s[0-9a-f]{8}):[0-9]+$/u.exec(args.element_token)?.[1];
  if (!id || !looks) return;
  const matches = [...looks].filter(look => look.id === id);
  if (matches.length !== 1) return;
  const [look] = matches;
  if (args.session !== look.session || (args.window_id !== undefined && args.window_id !== look.window.windowId)
      || (args.pid !== undefined && args.pid !== look.window.pid)
      || (args.target !== undefined && !onRow(args.target, look.window))) return;
  return look;
}

export function matchesSnapshotWindow(rows: WindowRow[] | null, snapshot: ScreenSnapshot): boolean {
  const matches = rows?.filter(row => row.windowId === snapshot.window.windowId);
  return matches?.length === 1 && sameWindow(matches[0], snapshot.window)
    && (snapshot.inputSent || matches[0].title === snapshot.window.title);
}

function tooSmall(row: Record<string, unknown>) {
  const bounds = row.bounds as { width?: unknown; height?: unknown } | undefined;
  const width = row.width ?? bounds?.width, height = row.height ?? bounds?.height;
  return (typeof width === "number" && width < 80) || (typeof height === "number" && height < 80);
}

function windowRank(row: Record<string, unknown>) {
  if (tooSmall(row)) return 2;
  return row.minimized || row.is_on_screen === false || row.on_current_space === false ||
    (row.layer != null && row.layer !== 0) || (row.kind && row.kind !== "normal") ? 1 : 0;
}

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The read's rows, or null when the reply cannot be read (P2: then nothing is sent). A row without integer pid and
 * window id makes the whole read unusable. A row without an app name (the real driver answers "" for a window that has none)
 * stays with an empty identity: judgeWithRead refuses acts on it and on its process, and other windows keep working (r418). */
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
    if (!Number.isInteger(row?.pid) || !Number.isInteger(row?.window_id)) return null;
    out.push({ pid: row.pid as number, windowId: row.window_id as number, identity: identityOf(row.bundle_id, row.app_name), title: text(row.title), small: tooSmall(row) || undefined });
  }
  return out;
}

export function windowKind(identity: string): WindowKind {
  if (!identity) return "unknown";
  return MURAGE_NAME.test(identity) ? "murage" : isBrowserIdentity(identity) ? "browser" : "app";
}

/** The kind by name, and by the title read at this moment for a browser window that shows Murage's own page (its approval cards are pressed there). */
function shownKind(identity: string, title: unknown): WindowKind {
  const kind = windowKind(identity);
  return kind === "browser" && MURAGE_PAGE.test(text(title) ?? "") ? "murage" : kind;
}

function isBrowserIdentity(identity: string): boolean {
  const lower = identity.toLowerCase();
  return BROWSER_BUNDLES.some(prefix => lower.split(/\s+/u).some(word => word === prefix.replace(/\.$/u, "") || word.startsWith(prefix))) || BROWSER_NAME.test(lower);
}

// At the pinned driver click, drag, scroll, type_text, press_key, hotkey and move_cursor also take a per-call `target` (a window
// by pid and window_id, or the desktop) and `scope: "desktop"`; either can move the call off the window the read checked. A target
// is sent only as a window with exactly those keys, and only when it names that same window (judgeWithRead).
const windowTarget = (value: unknown): value is { kind: "window"; window_id: number; pid?: number } => {
  const target = value as Record<string, unknown> | null;
  return !!target && typeof target === "object" && !Array.isArray(target) && target.kind === "window" && Number.isInteger(target.window_id)
    && (target.pid === undefined || Number.isInteger(target.pid)) && Object.keys(target).every(key => ["kind", "pid", "window_id"].includes(key));
};

/** Decide from the arguments whether a fresh window read is required. */
export function judgeWithoutRead(name: string, args: Record<string, unknown>, turn: ScreenTurn): ScreenVerdict | "read" {
  const kind = screenClass(name);
  if (kind === "never") return "unknown";
  // Before the free tools: move_cursor with scope "desktop" moves the real OS pointer (0.84.1 schema).
  if (args.scope !== undefined && args.scope !== "window") return "unknown";
  // coordinate_frame "desktop" with a pid or window id means the same as scope "desktop" (0.84.1 schema).
  if (args.coordinate_frame !== undefined && args.coordinate_frame !== "window") return "unknown";
  // start_session's capture_scope is a session-wide frame (0.73.7 schema, gone in 0.84.1); only "window" may be stored.
  if (args.capture_scope !== undefined && args.capture_scope !== "window") return "unknown";
  // get_window_state's screenshot_out_file makes the driver write a file at a path the bot names (0.84.1 schema).
  if (args.screenshot_out_file !== undefined) return "unknown";
  if (kind === "free" || kind === "list") return args.target === undefined ? "send" : "unknown";
  if (args.target !== undefined && !windowTarget(args.target)) return "unknown";
  if (kind === "app") {
    // At the pinned driver launch_path is run by the system shell, a name that is a URL or file path goes to xdg-open, and
    // additional_arguments reach the process: each can open the owner's browser at an address, so a launch carries no argument.
    if (args.additional_arguments !== undefined && !(Array.isArray(args.additional_arguments) && args.additional_arguments.length === 0)) return "unknown";
    if (args.launch_path !== undefined && !/^[^\s;|&$`<>()'"\\*?~{}[\]!#]+$/u.test(String(args.launch_path))) return "unknown";
    if (args.name !== undefined && /[/\\:]/u.test(String(args.name))) return "unknown";
    const named = [args.name, args.bundle_id, args.launch_path, args.app_name].map(text).filter((value): value is string => !!value);
    const urls = args.urls === undefined ? [] : Array.isArray(args.urls) ? args.urls : [args.urls];
    // Only a web address is a browser's; any other scheme (murage:, file:) would open whatever app the system names for it.
    if (named.some(value => /:\/\//u.test(value)) || urls.some(url => !/^https?:\/\//iu.test(String(url)))) return "unknown";
    // The driver matches a launch name against any unambiguous part of an app's display name (pinned 0.84.1), so a part of a browser's name is a browser.
    const part = text(args.name)?.toLowerCase();
    const kinds = named.map(windowKind);
    if (part && "murage".includes(part)) kinds.push("murage");
    if (urls.length > 0 || part && BROWSER_WORDS.some(word => word.includes(part))) kinds.push("browser");
    const verdict = screenVerdict(turn, foremost(kinds));
    if (verdict !== "send") return verdict;
    // A name cannot establish the identity of a separately supplied process.
    if (args.pid !== undefined) return Number.isInteger(args.pid) ? "read" : "unknown";
    return named.length === 0 && urls.length === 0 ? "unknown" : "send";
  }
  if (kind === "window") return Number.isInteger(args.window_id) ? "read" : "unknown";
  return Number.isInteger(args.pid) ? "read" : "unknown";
}

/** What a process or a launch counts as when its names differ. */
const foremost = (kinds: WindowKind[]): WindowKind => (["murage", "browser", "unknown"] as const).find(kind => kinds.includes(kind)) ?? "app";
/** A window's kind: its own name's, except that a nameless window (a file dialog) of a browser's or Murage's process is that app's. */
function rowKind(row: WindowRow, rows: WindowRow[]): WindowKind {
  return row.identity ? shownKind(row.identity, row.title) : foremost(rows.filter(item => item.pid === row.pid).map(item => shownKind(item.identity, item.title)));
}

/** The one answer to whether an input names a window or a process. undefined: it names none, so a fresh look is all it needs. */
function namedTarget(args: Record<string, unknown>): { windowId?: unknown; pid?: unknown } | undefined {
  const target = args.target as { window_id?: unknown; pid?: unknown } | undefined;
  // A target of its own must agree with the fields beside it: otherwise neither is the window that was looked at.
  const one = (a: unknown, b: unknown) => a === undefined || b === undefined || a === b ? a ?? b : null;
  const windowId = one(args.window_id, target?.window_id), pid = one(args.pid, target?.pid);
  return windowId === undefined && pid === undefined ? undefined : { windowId, pid };
}

/** The single window an input acts in, from the server's own read. Opening or closing an app by pid acts in none. */
export function inputWindow(name: string, args: Record<string, unknown>, rows: WindowRow[] | null): WindowRow | "several" | undefined {
  const named = namedTarget(args);
  if (!named || !rows || screenClass(name) === "app") return;
  if (named.windowId !== undefined) return rows.find(row => row.windowId === named.windowId);
  const owned = rows.filter(row => row.pid === named.pid);
  return owned.length > 1 ? "several" : owned[0];
}

export const sameWindow = (a: WindowRow, b: WindowRow) => a.windowId === b.windowId && a.pid === b.pid && a.identity === b.identity;

/** Every comparison of an input with the window of the look it answers (undefined: there was none to look at). Without rows only its own arguments are compared. */
export function differsFromLook(name: string, args: Record<string, unknown>, seen: WindowRow | undefined, rows: WindowRow[] | null): "other" | "several" | "changed" | undefined {
  const named = namedTarget(args);
  if (!named) return;
  if (!seen || (named.windowId !== undefined && named.windowId !== seen.windowId) || (named.pid !== undefined && named.pid !== seen.pid)) return "other";
  if (!rows || screenClass(name) === "app") return;
  const target = inputWindow(name, args, rows);
  if (target === "several") return target;
  return target && sameWindow(target, seen) && target.title === seen.title ? undefined : "changed";
}

const onRow = (target: unknown, row: WindowRow) => windowTarget(target) && target.window_id === row.windowId && (target.pid === undefined || target.pid === row.pid);

/** Judged on the server's own read only: never on the bot's words or an earlier reply. */
export function judgeWithRead(name: string, args: Record<string, unknown>, rows: WindowRow[] | null, turn: ScreenTurn): ScreenVerdict {
  if (!rows) return "unknown";
  const kind = screenClass(name);
  if (kind === "window") {
    const row = rows.find(item => item.windowId === args.window_id);
    if (!row || (args.pid !== undefined && row.pid !== args.pid)) return "window-mismatch";
    if (args.target !== undefined && !onRow(args.target, row)) return "unknown";
    const targetKind = rowKind(row, rows);
    const verdict = screenVerdict(turn, targetKind);
    return verdict === "send" && name === "bring_to_front" && targetKind === "browser" && row.small ? "small" : verdict;
  }
  const owned = rows.filter(item => item.pid === args.pid);
  // A window id or target on a process call must be one of that process's windows in the read.
  if (args.window_id !== undefined && !owned.some(item => item.windowId === args.window_id)) return kind === "pid" ? "window-mismatch" : "unknown";
  if (owned.length === 0) return "unknown";
  if (args.target !== undefined && !owned.some(item => onRow(args.target, item))) return "unknown";
  return screenVerdict(turn, foremost(owned.map(item => shownKind(item.identity, item.title))));
}

// The fields the pinned driver (0.84.1) answers in a window or app row: its list_windows and list_apps output schemas, plus the flat
// x, y, width and height. Any other field may carry another window's title, so it is left out of the bot's list.
const ROW_FIELDS = new Set(["pid", "window_id", "app_name", "bundle_id", "name", "title", "kind", "bounds", "x", "y", "width", "height",
  "z_index", "layer", "is_on_screen", "minimized", "on_current_space", "current_space_id", "space_ids", "active", "running", "last_used", "launch_path"]);
const holdsNoText = (value: unknown) => value === null || typeof value !== "object" || Object.values(value).every(item => item === null || typeof item === "number");

/** L: only rows the turn may act on reach the bot (a tab title is page text). null = the reply cannot be filtered. */
export function listedRows(result: unknown, turn: ScreenTurn): unknown | null {
  const reply = result as { isError?: unknown; structuredContent?: Record<string, unknown>; content?: unknown[] } | null;
  if (!reply || typeof reply !== "object") return null;
  // A list error's text may carry a window or tab title, so it is refused like an unreadable reply.
  if (reply.isError === true) return null;
  const hidden = new Set<unknown>();
  const notice = () => {
    if (!hidden.size) return [];
    const count = hidden.size + (hidden.size === 1 ? " browser window" : " browser windows");
    const route = turn.route === "my-chrome" ? "My Chrome" : "your own browser";
    const stopped = turn.browser === "owner-stopped";
    const why = stopped ? "the owner stopped browser work in this chat"
      : turn.route === "waiting" ? "browser work is waiting for the owner" : `${route} is working`;
    const next = stopped ? "Wait for the owner to restart it."
      : turn.route === "waiting" ? "Ask the owner for help."
      : turn.route === "own-with-chrome" ? "Use your own browser for web pages or ask the owner to switch to My Chrome or help you."
      : `Use ${route} for web pages or ask the owner for help.`;
    return [{ type: "text", text: `${count} left out because ${why}. You can't work in the omitted windows with screen tools. ${next}` }];
  };
  // A window row is named by the same two fields as in windowRows; an app row by its name too.
  const keep = (list: string, rows: Record<string, unknown>[]) => {
    const kinds = rows.map(row => identityOf(row?.bundle_id, row?.app_name, list === "windows" ? undefined : row?.name) ? shownKind(identityOf(row.bundle_id, row.app_name, row.name), list === "windows" ? row.title : undefined) : "unknown");
    // A nameless window counts as in rowKind: as the browser or Murage whose process it belongs to.
    return (row: Record<string, unknown>, at: number) => {
      const kind = kinds[at] === "unknown" && list === "windows" && Number.isInteger(row?.pid)
        ? foremost(kinds.filter((_, other) => rows[other]?.pid === row.pid)) : kinds[at]!;
      const verdict = screenVerdict(turn, kind);
      if (verdict === "browser" || verdict === "owner-stopped") {
        // Count windows once across both lists. An app by itself says nothing about open windows.
        if (list === "windows") hidden.add(Number.isInteger(row.window_id) ? row.window_id : row);
        else if (Array.isArray(row.windows)) row.windows.forEach(keep("windows", row.windows));
      }
      return verdict === "send";
    };
  };
  // The real list_apps row carries that app's own windows (0.84.1), so a browser window under a plainly named process is dropped there too.
  const plainRows = (list: string, rows: Record<string, unknown>[]): Record<string, unknown>[] => {
    const visible = rows.filter(keep(list, rows));
    if (list === "windows") visible.sort((a, b) => windowRank(a) - windowRank(b));
    return visible.map(row => Object.fromEntries(Object.entries(row)
    .filter(([key, value]) => key === "windows" ? Array.isArray(value) : ROW_FIELDS.has(key) && holdsNoText(value))
    .map(([key, value]) => [key, key === "windows" ? plainRows(key, value as Record<string, unknown>[]) : value])));
  };
  const filterList = (value: unknown) => {
    if (Array.isArray(value)) return plainRows(value.every(row => Number.isInteger(row?.window_id) && Number.isInteger(row?.pid)) ? "windows" : "apps", value);
    if (value && typeof value === "object") {
      // Only the filtered windows/apps lists reach the bot; any other key may carry a browser row or
      // title, and an object with neither list is a shape the filter cannot read (refused).
      const keys = ["windows", "apps"].filter(key => Array.isArray((value as Record<string, unknown>)[key]));
      if (keys.length === 0) return null;
      return Object.fromEntries(keys.map(key => [key, plainRows(key, (value as Record<string, unknown>)[key] as Record<string, unknown>[])]));
    }
    return null;
  };
  const structured = reply.structuredContent === undefined ? undefined : filterList(reply.structuredContent);
  if (reply.structuredContent !== undefined && structured === null) return null;
  // The real driver (0.84.1) answers its list in structuredContent and one plain sentence naming every window title as text.
  // Then the filtered list is the whole answer, as text too: the driver's own words are never read and never handed on.
  if (structured !== undefined && !Array.isArray(structured)) return { content: [{ type: "text", text: JSON.stringify(structured) }, ...notice()], structuredContent: structured };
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
  // Only the filtered parts are answered: any other key on the reply never reaches the bot.
  return { content: [...content, ...notice()], ...(structured === undefined ? {} : { structuredContent: structured }) };
}
