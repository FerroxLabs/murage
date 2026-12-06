// q1024-toolgaps L1 (TOOLAUDIT-B :11641): docs/computer-use-integration.md listed a cua-driver "screenshot" tool. cua-driver
// serves no such name ("Unknown tool: screenshot", the RC13 root fact); a list copied from the doc re-seeds it into
// PENDING_GRANT_TOOLS. Every name the doc lists as the driver's tool surface must be one the driver serves.
// DRIVER_TOOLS: the real cua-driver 0.55.0 tools/list names (the same names 0.69.2 keeps), as in cua-pending-grant-names-1024-api.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const DRIVER_TOOLS = new Set([
  "bring_to_front", "browser_click", "browser_dialog", "browser_download", "browser_motion_policy", "browser_navigate",
  "browser_pointer", "browser_prepare", "browser_select", "browser_set_input_files", "browser_type",
  "check_for_update", "check_permissions", "click", "clipboard_read", "clipboard_write", "double_click", "drag",
  "end_session", "get_accessibility_tree", "get_agent_cursor_state", "get_browser_state", "get_config",
  "get_cursor_position", "get_desktop_state", "get_guide", "get_recording_state", "get_screen_size", "get_session",
  "get_window_state", "health_report", "hotkey", "install_extension", "install_ffmpeg", "invoke_menu", "kill_app",
  "launch_app", "list_apps", "list_sessions", "list_windows", "mouse_button_down", "mouse_button_up", "mouse_drag",
  "move_cursor", "page", "parallel_mouse_drag", "parse_visual_regions", "press_key", "replay_trajectory",
  "right_click", "run_script", "run_steps", "scroll", "set_agent_cursor_enabled", "set_agent_cursor_motion",
  "set_agent_cursor_theme", "set_config", "set_value", "set_window_frame", "start_recording", "start_session",
  "stop_recording", "type_text", "verify_state", "zoom",
]);

it("every tool the computer-use doc lists as cua-driver's surface is one cua-driver serves", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "computer-use-integration.md"), "utf8");
  // the list runs from the colon to the first full stop: "start_session, click, ..., zoom."
  const list = /Driver tool surface \(per `cua-driver list-tools`\):([^.]*)\./.exec(doc)?.[1];
  expect(list, "the doc's driver tool surface list").toBeTruthy();
  const listed = list!.split(",").map(name => name.trim());
  expect(listed.length).toBeGreaterThan(15);
  expect(listed.filter(name => !DRIVER_TOOLS.has(name))).toEqual([]);
});
