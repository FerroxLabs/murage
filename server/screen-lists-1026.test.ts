// C4 (MAIN r416): what the bot is told when it lists windows or apps. The fixture is the real driver's own answer (cua-driver
// 0.84.1): one plain sentence naming every window title, plus the list in structuredContent. The booted server's route over the
// same fixture is server/host-computer-owner-path.test.ts "C4".
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BrowserEngineError, browserNotPrepared } from "./browser-engine-error.ts";
import { BROWSER_TAB_CLOSED, BROWSER_TAB_REPLACED } from "./browser-lock.ts";
import { judgeWithRead, judgeWithoutRead, listedRows, opensScreen, screenVerdict, windowKind, windowRows, type ScreenTurn } from "./screen-bind.ts";

type Reply = { content: { type: string; text: string }[]; structuredContent: Record<string, Record<string, unknown>[]> };
const recorded = JSON.parse(readFileSync(new URL("./testing/cua-lists-0.84.1.json", import.meta.url), "utf8")) as Record<"list_windows" | "list_apps", Reply>;
const WORKING: ScreenTurn = { noLimits: false, browser: "working" };
const LISTED = (reply: unknown) => listedRows(reply, WORKING);
const WORD = { pid: 4242, window_id: 7, app_name: "Microsoft Word", title: "Letter" };
const CHROME = { pid: 5151, window_id: 21, app_name: "Google Chrome", title: "Inbox - Google Chrome" };
const SENTENCE = { type: "text", text: 'Found 2 windows:\n  window_id=21 pid=5151 "Inbox - Google Chrome" app=Google Chrome' };
const omitted = (count: number) => ({ type: "text", text: `${count} browser window${count === 1 ? "" : "s"} left out because your own browser is working. You can't work in the omitted windows with screen tools. Use your own browser for web pages or ask the owner for help.` });
const answered = (list: unknown, hidden = 0) => ({ content: [{ type: "text", text: JSON.stringify(list) }, ...(hidden ? [omitted(hidden)] : [])], structuredContent: list });

describe("the real driver's lists (0.84.1)", () => {
  it("gives the bot its app windows, as the list and as text", () => {
    const reply = listedRows(recorded.list_windows, WORKING) as Reply | null;
    expect(reply?.structuredContent.windows.map(row => row.title)).toEqual(["Plain no pid", "xclock", "Shopping list"]);
    expect(reply).toEqual(answered(reply?.structuredContent, 1));
  });

  it("gives the bot its apps and no other list the driver adds", () => {
    const reply = listedRows(recorded.list_apps, WORKING) as Reply | null;
    expect(Object.keys(recorded.list_apps.structuredContent)).toEqual(["apps", "processes"]);
    expect(Object.keys(reply?.structuredContent ?? {})).toEqual(["apps"]);
    expect(reply?.structuredContent.apps.map(row => row.name)).toContain("xclock");
    expect(reply).toEqual(answered(reply?.structuredContent, 1));
  });

  it("keeps a browser's title out, in the sentence and in the list", () => {
    expect(recorded.list_windows.content[0].text).toContain("Inbox - Google Chrome");
    expect(recorded.list_apps.content[0].text).toContain("google-chrome");
    const replies = [listedRows(recorded.list_windows, WORKING), listedRows(recorded.list_apps, WORKING)];
    expect(replies).not.toContain(null);
    expect(JSON.stringify(replies)).not.toMatch(/chrome|inbox|found \d/iu);
  });

  it("keeps a browser window out of the app row that owns it", () => {
    const owner = recorded.list_apps.structuredContent.apps.find(row => JSON.stringify(row.windows).includes("Inbox - Google Chrome"));
    expect(owner?.name).toBe("python3");
    const reply = LISTED({ content: [SENTENCE], structuredContent: { apps: [{ name: "helper", pid: 5151, windows: [CHROME, WORD] }] } });
    expect(reply).toEqual(answered({ apps: [{ name: "helper", pid: 5151, windows: [WORD] }] }, 1));
  });

  it("keeps a browser title out of any other field of a kept row, at any depth", () => {
    const inner = { ...WORD, bounds: { x: 1, y: 2, width: 3, height: 4, label: CHROME.title }, windows: [CHROME, { ...WORD, note: CHROME.title }] };
    const reply = LISTED({ content: [SENTENCE], structuredContent: {
      apps: [{ name: "Notes", pid: 4242, frontmost: CHROME, last_title: CHROME.title, windows: [inner] }, { name: "Mail", pid: 1, windows: { a: CHROME } }],
      windows: [{ ...WORD, space_ids: [1, 2], behind: [CHROME.title] }],
    } });
    expect(reply).toEqual(answered({
      windows: [{ ...WORD, space_ids: [1, 2] }],
      apps: [{ name: "Notes", pid: 4242, windows: [{ ...WORD, windows: [WORD] }] }, { name: "Mail", pid: 1 }],
    }, 1));
  });

  it.each([["Arc", "Arc"], ["Arc.exe", "Arc"], ["Arc", "Tabs"], ["web-app", "Web"]])("leaves out a browser whose name must stand alone beside another name (%s, %s)", (bundle_id, app_name) => {
    const browser = { pid: 5151, window_id: 21, bundle_id, app_name, title: "Inbox" };
    expect(LISTED({ content: [SENTENCE], structuredContent: { windows: [WORD, browser] } })).toEqual(answered({ windows: [WORD] }, 1));
    expect(judgeWithRead("click", { window_id: 21 }, windowRows({ structuredContent: { windows: [WORD, browser] } }), WORKING)).toBe("browser");
  });

  it("counts bare windows but never infers windows from bare apps", () => {
    const bare = (rows: object[]) => LISTED({ content: [{ type: "text", text: JSON.stringify(rows) }] });
    expect(bare([WORD, CHROME])).toEqual({ content: [{ type: "text", text: JSON.stringify([WORD]) }, omitted(1)] });
    expect(bare([{ pid: CHROME.pid, name: CHROME.app_name }])).toEqual({ content: [{ type: "text", text: "[]" }] });
  });

  it("keeps every field the real driver answers", () => {
    const kept = [listedRows(recorded.list_windows, WORKING), listedRows(recorded.list_apps, WORKING)] as (Reply | null)[];
    expect(kept[0]?.structuredContent.windows).toEqual(recorded.list_windows.structuredContent.windows.filter(row => ["plain-app", "XClock", "Notes-app"].includes(String(row.app_name))));
    expect(kept[1]?.structuredContent.apps.find(row => row.name === "xclock")).toEqual(recorded.list_apps.structuredContent.apps.find(row => row.name === "xclock"));
  });

  it("leaves out a row without an app name and keeps the others", () => {
    expect(recorded.list_windows.structuredContent.windows.filter(row => row.app_name === "")).toHaveLength(2);
    const reply = LISTED({ content: [SENTENCE], structuredContent: { windows: [WORD, { pid: 9, window_id: 9, title: "No name" }, { pid: 9, window_id: 10, app_name: "", name: "Notes", title: "No app name" }, null, CHROME] } });
    expect(reply).toEqual(answered({ windows: [WORD] }, 1));
  });
});

describe("what stays refused or filtered as before", () => {
  it.each([
    ["the sentence alone", { content: [SENTENCE] }],
    ["an error, even with a list", { isError: true, content: [SENTENCE], structuredContent: { windows: [WORD] } }],
    ["structured content without a list", { content: [{ type: "text", text: JSON.stringify({ windows: [WORD] }) }], structuredContent: { results: [CHROME] } }],
    ["the sentence with a bare structured array", { content: [SENTENCE], structuredContent: [WORD] }],
    ["a picture without a list", { content: [{ type: "image", data: "", mimeType: "image/png" }] }],
  ])("%s is refused", (_name, reply) => { expect(listedRows(reply, WORKING)).toBeNull(); });

  it("a JSON text without structured content is filtered", () => {
    expect(LISTED({ content: [{ type: "text", text: JSON.stringify({ windows: [WORD, CHROME], frontmost: CHROME }) }] }))
      .toEqual({ content: [{ type: "text", text: JSON.stringify({ windows: [WORD] }) }, omitted(1)] });
  });
});

// C4b (MAIN r418). The recording has two windows without a WM_CLASS, for which the real driver answers app_name "".
describe("the server's own read of a screen with nameless windows", () => {
  const rows = windowRows(recorded.list_windows);
  const at = (title: string) => { const row = recorded.list_windows.structuredContent.windows.find(item => item.title === title)!; return { pid: row.pid, window_id: row.window_id }; };
  it("lets the bot act on a named window", () => {
    expect(judgeWithRead("get_window_state", at("Shopping list"), rows, WORKING)).toBe("send");
    expect(judgeWithRead("type_text", { pid: at("Shopping list").pid, text: "x" }, rows, WORKING)).toBe("send");
  });
  it("refuses the nameless window and its process, and still names the browser", () => {
    expect(rows).not.toBeNull();
    expect(judgeWithRead("click", at("Plain no class"), rows, WORKING)).toBe("unknown");
    expect(judgeWithRead("type_text", { pid: at("Plain no class").pid, text: "x" }, rows, WORKING)).toBe("unknown");
    expect(judgeWithRead("click", at("Inbox - Google Chrome"), rows, WORKING)).toBe("browser");
  });
});

// SCREENWEB-1027: the one decision, level x browser state x window kind.
const STATES = ["none", "not-connected", "stopped", "failed", "working", "owner-stopped"] as const;
describe("when the screen may be used on a window", () => {
  it.each([false, true].flatMap(noLimits => STATES.map(browser => ({ noLimits, browser }))))("No limits $noLimits, browser $browser", turn => {
    // The owner's Stop wins at every level.
    const browser = turn.browser === "owner-stopped" ? "owner-stopped" : turn.noLimits || turn.browser !== "working" ? "send" : "browser";
    expect((["app", "browser", "murage", "unknown"] as const).map(kind => screenVerdict(turn, kind))).toEqual(["send", browser, "murage", "unknown"]);
  });

  it.each([
    ["com.google.Chrome", "Google Chrome", "browser"], ["", "chrome.exe", "browser"], ["", "msedge.exe", "browser"], ["com.apple.Safari", "Safari", "browser"],
    ["org.mozilla.firefox", "Firefox", "browser"], ["com.apple.appkit.xpc.openAndSavePanelService", "Open and Save Panel Service (Google Chrome)", "browser"],
    ["com.murage.app", "Murage", "murage"], ["com.murage.app.helper", "Murage Helper (Renderer)", "murage"], ["", "Murage.exe", "murage"], ["", "murage", "murage"],
    ["com.apple.appkit.xpc.openAndSavePanelService", "Open and Save Panel Service (Murage)", "murage"],
    ["com.example.notes", "Notes about Murage", "app"], ["", "Murage Diary", "app"], ["com.murage.apple", "Diary", "app"], ["", "Operation Desk", "app"],
    ["", "DB Browser for SQLite", "app"], ["com.microsoft.Word", "Microsoft Word", "app"], ["", "", "unknown"],
  ])("%s %s is %s", (bundle_id, app_name, kind) => {
    expect(windowKind(windowRows({ structuredContent: { windows: [{ pid: 1, window_id: 2, bundle_id, app_name }] } })![0].identity)).toBe(kind);
  });

  // Every code the browser tools can answer with, read from the sources that make them. A code that is new fails here until its side is named below,
  // and stays closed meanwhile: opensScreen knows only what opens.
  const OPENS = ["browser_extension_failed", "browser_not_running", "browser_not_started", "browser_user_chrome_off", "command_timeout", "host_offline"];
  const CLOSED = `
    absolute_state_directory_required action_approval_required allow_limit authentication_failed binding_busy binding_capacity binding_inactive binding_retired
    binding_stopped binding_unauthorized bootstrap_changed bootstrap_only bootstrap_timeout broker_busy browser_busy_sibling browser_close_failed browser_closing
    browser_control_changed browser_draining browser_extension_arguments browser_extension_not_ready browser_extension_refused browser_extension_setup_required
    browser_fresh_tab browser_held browser_helper_repair_required browser_not_authorized browser_profile_busy browser_protected_owner_input
    browser_protected_sensitive_page browser_protected_tab browser_reopen_failed browser_resume_timeout browser_sandbox_no_browser browser_sandbox_unavailable
    browser_snapshot_required browser_user_chrome_allow browser_waiting_for_owner clipboard_denied close_timeout command_required context_denied
    deadline_exceeded_uncertain desktop_required document_reconciliation_required document_url_required download_policy_unavailable forget_in_progress
    frame_mask_unavailable frames_unavailable gate_reentry gate_token grant_full grant_off handoff_use_continue handover_required host_lost_uncertain human_handover
    incognito_denied incompatible_capabilities invalid_action invalid_approval invalid_command invalid_config_alias invalid_deadline invalid_file invalid_id invalid_origin
    invalid_params invalid_path invalid_record invalid_request_sequence invalid_rule invalid_runtime_document invalid_runtime_state invalid_service_configuration
    invalid_service_state invalid_state keyboard_type masking_unavailable method_denied newer_state newer_version not_full not_handoff not_paused not_newest not_stopped
    owner_action_required persistence_failed persistence_unavailable presence_unavailable profile_busy profile_handshake_required reconnect_required release_pending
    replayed_request request_replay request_sequence_gap request_sequence_mismatch reshare_required response_binding_mismatch response_too_large resume_failed
    resume_in_flight resume_unconfirmed revision_changed share_changed site_consent_required site_denied socket_path_too_long stale_binding stale_document stale_generation
    storage_unavailable tab_not_shared tab_owned takeover_unavailable too_many_sites uncertain unexpected_browser_message unknown_binding unknown_ref unknown_state_version
    unsafe_file unsafe_state_directory unsafe_state_file unsupported_operation update_extension update_murage update_required wrong_profile`.trim().split(/\s+/u);
  const MAKERS = ["browser-turn-execution", "browser-lock", "browser-control", "browser-native-relay", "browser-document-guard", "browser-sandbox", "browser-engine", "browser-session-gate", "browser-binding-registration",
    "browser-extension-broker", "browser-extension-service", "browser-extension-policy", "browser-extension-integration", "browser-extension-executor", "browser-extension-engine", "browser-extension-engine-read", "browser-extension-snapshot",
    "browser-extension-refusals", "browser-extension-approvals", "browser-extension-sites"].map(name => `./${name}.ts`).concat("../extensions/murage-browser/runtime.mjs", "../extensions/murage-browser/service-worker.mjs");
  const made = () => { const found = new Set<string>();
    for (const file of MAKERS) { const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const form of [/\b(?:fail|\w*Refusal|transitionError|refuse|Error)\(\s*["']([a-z]+(?:_[a-z]+)+|uncertain)["']/gu, /\bcode\s*[:=]\s*["']([a-z]+(?:_[a-z]+)+|uncertain)["']/gu, /^ {2}([a-z]+(?:_[a-z]+)+|uncertain): (?:\[\d|[`"])/gmu]) for (const match of source.matchAll(form)) found.add(match[1]!); }
    return [...found].sort(); };
  it("every code a browser tool can answer with has its side", () => { expect(made()).toEqual([...OPENS, ...CLOSED].sort()); });
  it.each([...OPENS.map(code => [code, true] as const), ...CLOSED.map(code => [code, false] as const), ["a_code_nobody_named", false], ["browser_arguments", false], ["browser_route_error", false], [undefined, false], [-32602, false]] as [unknown, boolean][])("a browser call answered with %s opens the screen: %s", (code, opens) => {
    expect(opensScreen(Object.assign(new Error("fixture"), { code }))).toBe(opens);
  });
  it.each([["the engine did not start", new BrowserEngineError("start"), true], ["the engine died", new BrowserEngineError("failed"), true], ["the browser's files are not ready", browserNotPrepared(new Error("fixture")), true],
    ["the page check lost its connection", new Error("Browser guard disconnected"), true], ["the bot's tab is gone and no new one opened", { isError: true, content: [{ type: "text", text: BROWSER_TAB_CLOSED }] }, true],
    ["a new tab replaced the closed one", { isError: true, content: [{ type: "text", text: BROWSER_TAB_REPLACED }] }, false], ["a page that quotes that sentence", { content: [{ type: "text", text: BROWSER_TAB_CLOSED }] }, false],
    ["the engine did not find the element", { isError: true, content: [{ type: "text", text: "Element not found" }] }, false], ["an error without a code", new Error("fixture"), false], ["nothing", undefined, false],
  ] as [string, unknown, boolean][])("%s", (_what, answer, opens) => { expect(opensScreen(answer)).toBe(opens); });

  const OPEN: ScreenTurn = { noLimits: true, browser: "working" };
  const MURAGE = { pid: 6161, window_id: 31, app_name: "Murage", title: "Private" };
  const DIALOG = { pid: 5151, window_id: 22, app_name: "", title: "Open" };
  const NAMELESS = { pid: 9, window_id: 9, app_name: "", title: "?" };
  it("never sends a focus click to Murage itself", () => {
    const rows = windowRows({ structuredContent: { windows: [MURAGE] } });
    expect(judgeWithRead("bring_to_front", { window_id: MURAGE.window_id }, rows, OPEN)).toBe("murage");
  });
  it("lists browser windows and their file dialogs when open, never Murage or a nameless window", () => {
    const reply = { content: [SENTENCE], structuredContent: { windows: [WORD, CHROME, DIALOG, MURAGE, NAMELESS] } };
    expect(listedRows(reply, OPEN)).toEqual(answered({ windows: [WORD, CHROME, DIALOG] }));
    expect(listedRows(reply, WORKING)).toEqual(answered({ windows: [WORD] }, 2));
    const apps = { content: [SENTENCE], structuredContent: { apps: [{ name: "Google Chrome", pid: 5151, windows: [CHROME, DIALOG] }, { name: "Murage", pid: 6161, windows: [MURAGE] }] } };
    expect(listedRows(apps, OPEN)).toEqual(answered({ apps: [{ name: "Google Chrome", pid: 5151, windows: [CHROME, DIALOG] }] }));
  });
  // Murage's own page in a browser holds the bot's approval cards. It is known by the app's exact document title, read at the action.
  const TITLE = /<title>([^<]+)<\/title>/u.exec(readFileSync(new URL("../index.html", import.meta.url), "utf8"))![1]!;
  it.each([
    ["Google Chrome", `${TITLE} - Google Chrome`, true], ["Google Chrome", TITLE, true], ["Google Chrome", `${TITLE} - Google Chrome - Fixture`, true], ["firefox", `${TITLE} \u2014 Mozilla Firefox`, true],
    ["msedge.exe", `${TITLE} and 3 more pages - Personal - Microsoft\u200b Edge`, true], ["msedge.exe", `${TITLE} - Microsoft Edge`, true], ["Safari", TITLE, true],
    ["Google Chrome", `${TITLE} - Docs - Google Chrome`, false], ["Google Chrome", `News about ${TITLE} - Google Chrome`, false], ["Google Chrome", `${TITLE}s - Google Chrome`, false], ["Safari", `${TITLE} review`, false],
    ["Microsoft Word", TITLE, false],
  ])("a %s window titled %j is Murage's own page: %s", (app_name, title, own) => {
    const row = { pid: 5151, window_id: 24, app_name, title }, rows = windowRows({ structuredContent: { windows: [WORD, row] } });
    for (const turn of [OPEN, { noLimits: false, browser: "failed" } as ScreenTurn]) {
      for (const [name, args] of [["get_window_state", { window_id: 24 }], ["click", { pid: 5151, window_id: 24 }], ["press_key", { pid: 5151, key: "Return" }]] as const)
        expect.soft(judgeWithRead(name, args, rows, turn), name).toBe(own ? "murage" : "send");
      expect.soft(listedRows({ content: [SENTENCE], structuredContent: { windows: [WORD, row] } }, turn)).toEqual(answered({ windows: own ? [WORD] : [WORD, row] }));
    }
  });
  it("a process that also holds a Murage window stays closed", () => {
    const rows = windowRows({ structuredContent: { windows: [CHROME, { ...MURAGE, pid: 5151 }] } });
    expect(judgeWithRead("type_text", { pid: 5151, text: "x" }, rows, OPEN)).toBe("murage");
    expect(judgeWithRead("kill_app", { name: "Google Chrome", pid: 5151 }, rows, OPEN)).toBe("murage");
  });
  it.each([[{ name: "mura" }, "murage"], [{ launch_path: "/opt/Murage/murage" }, "murage"], [{ name: "Google Chrome", urls: ["https://example.invalid/"] }, "send"],
    [{ name: "Google Chrome", urls: ["murage://fixture"] }, "unknown"], [{ name: "Google Chrome", urls: ["file:///fixture"] }, "unknown"], [{ bundle_id: "murage://fixture" }, "unknown"],
    [{ name: "Google Chrome", additional_arguments: ["--fixture"] }, "unknown"], [{ name: "Google Chrome", pid: 6161 }, "read"]])("launch %j at No limits: %s", (args, verdict) => {
    expect(judgeWithoutRead("launch_app", args, OPEN)).toBe(verdict);
  });
});

it.each([
  [{ ...WORKING, route: "my-chrome" }, "My Chrome is working. You can't work in the omitted windows with screen tools. Use My Chrome for web pages or ask the owner for help."],
  [{ ...WORKING, route: "waiting" }, "browser work is waiting for the owner. You can't work in the omitted windows with screen tools. Ask the owner for help."],
  [{ noLimits: true, browser: "owner-stopped" }, "the owner stopped browser work in this chat. You can't work in the omitted windows with screen tools. Wait for the owner to restart it."],
] as const)("counts a window once across app and window lists for %j", (turn, reason) => {
  const app = { name: CHROME.app_name, windows: [CHROME, { ...CHROME, window_id: 27 }] };
  const structuredContent = { apps: [app], windows: [CHROME, WORD] };
  const reply = listedRows({ structuredContent, content: [SENTENCE] }, turn);
  const kept = { windows: [WORD], apps: [] };
  expect(reply).toEqual({ structuredContent: kept, content: [
    { type: "text", text: JSON.stringify(kept) }, { type: "text", text: "2 browser windows left out because " + reason },
  ] });
});
