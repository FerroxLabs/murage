// C4 (MAIN r416): what the bot is told when it lists windows or apps. The fixture is the real driver's own answer (cua-driver
// 0.73.7): one plain sentence naming every window title, plus the list in structuredContent. The booted server's route over the
// same fixture is server/host-computer-owner-path.test.ts "C4".
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { judgeWithRead, windowRows, withoutBrowserRows } from "./screen-bind.ts";

type Reply = { content: { type: string; text: string }[]; structuredContent: Record<string, Record<string, unknown>[]> };
const recorded = JSON.parse(readFileSync(new URL("./testing/cua-lists-0.73.7.json", import.meta.url), "utf8")) as Record<"list_windows" | "list_apps", Reply>;
const WORD = { pid: 4242, window_id: 7, app_name: "Microsoft Word", title: "Letter" };
const CHROME = { pid: 5151, window_id: 21, app_name: "Google Chrome", title: "Inbox - Google Chrome" };
const SENTENCE = { type: "text", text: 'Found 2 windows:\n  window_id=21 pid=5151 "Inbox - Google Chrome" app=Google Chrome' };
const answered = (list: unknown) => ({ content: [{ type: "text", text: JSON.stringify(list) }], structuredContent: list });

describe("the real driver's lists (0.73.7)", () => {
  it("gives the bot its app windows, as the list and as text", () => {
    const reply = withoutBrowserRows(recorded.list_windows) as Reply | null;
    expect(reply?.structuredContent.windows.map(row => row.title)).toEqual(["Plain no pid", "xclock", "Shopping list"]);
    expect(reply).toEqual(answered(reply?.structuredContent));
  });

  it("gives the bot its apps and no other list the driver adds", () => {
    const reply = withoutBrowserRows(recorded.list_apps) as Reply | null;
    expect(Object.keys(recorded.list_apps.structuredContent)).toEqual(["apps", "processes"]);
    expect(Object.keys(reply?.structuredContent ?? {})).toEqual(["apps"]);
    expect(reply?.structuredContent.apps.map(row => row.name)).toContain("xclock");
    expect(reply).toEqual(answered(reply?.structuredContent));
  });

  it("keeps a browser's title out, in the sentence and in the list", () => {
    expect(recorded.list_windows.content[0].text).toContain("Inbox - Google Chrome");
    expect(recorded.list_apps.content[0].text).toContain("google-chrome");
    const replies = [withoutBrowserRows(recorded.list_windows), withoutBrowserRows(recorded.list_apps)];
    expect(replies).not.toContain(null);
    expect(JSON.stringify(replies)).not.toMatch(/chrome|inbox|found \d/iu);
  });

  it("keeps a browser window out of the app row that owns it", () => {
    const owner = recorded.list_apps.structuredContent.apps.find(row => JSON.stringify(row.windows).includes("Inbox - Google Chrome"));
    expect(owner?.name).toBe("python3");
    const reply = withoutBrowserRows({ content: [SENTENCE], structuredContent: { apps: [{ name: "helper", pid: 5151, windows: [CHROME, WORD] }] } });
    expect(reply).toEqual(answered({ apps: [{ name: "helper", pid: 5151, windows: [WORD] }] }));
  });

  it("keeps a browser title out of any other field of a kept row, at any depth", () => {
    const inner = { ...WORD, bounds: { x: 1, y: 2, width: 3, height: 4, label: CHROME.title }, windows: [CHROME, { ...WORD, note: CHROME.title }] };
    const reply = withoutBrowserRows({ content: [SENTENCE], structuredContent: {
      apps: [{ name: "Notes", pid: 4242, frontmost: CHROME, last_title: CHROME.title, windows: [inner] }, { name: "Mail", pid: 1, windows: { a: CHROME } }],
      windows: [{ ...WORD, space_ids: [1, 2], behind: [CHROME.title] }],
    } });
    expect(reply).toEqual(answered({
      windows: [{ ...WORD, space_ids: [1, 2] }],
      apps: [{ name: "Notes", pid: 4242, windows: [{ ...WORD, windows: [WORD] }] }, { name: "Mail", pid: 1 }],
    }));
  });

  it.each([["Arc", "Arc"], ["Arc.exe", "Arc"], ["Arc", "Tabs"], ["web-app", "Web"]])("leaves out a browser whose name must stand alone beside another name (%s, %s)", (bundle_id, app_name) => {
    const browser = { pid: 5151, window_id: 21, bundle_id, app_name, title: "Inbox" };
    expect(withoutBrowserRows({ content: [SENTENCE], structuredContent: { windows: [WORD, browser] } })).toEqual(answered({ windows: [WORD] }));
    expect(judgeWithRead("click", { window_id: 21 }, windowRows({ structuredContent: { windows: [WORD, browser] } }))).toBe("browser");
  });

  it("keeps every field the real driver answers", () => {
    const kept = [withoutBrowserRows(recorded.list_windows), withoutBrowserRows(recorded.list_apps)] as (Reply | null)[];
    expect(kept[0]?.structuredContent.windows).toEqual(recorded.list_windows.structuredContent.windows.filter(row => ["plain-app", "XClock", "Notes-app"].includes(String(row.app_name))));
    expect(kept[1]?.structuredContent.apps.find(row => row.name === "xclock")).toEqual(recorded.list_apps.structuredContent.apps.find(row => row.name === "xclock"));
  });

  it("leaves out a row without an app name and keeps the others", () => {
    expect(recorded.list_windows.structuredContent.windows.filter(row => row.app_name === "")).toHaveLength(2);
    const reply = withoutBrowserRows({ content: [SENTENCE], structuredContent: { windows: [WORD, { pid: 9, window_id: 9, title: "No name" }, { pid: 9, window_id: 10, app_name: "", name: "Notes", title: "No app name" }, null, CHROME] } });
    expect(reply).toEqual(answered({ windows: [WORD] }));
  });
});

describe("what stays refused or filtered as before", () => {
  it.each([
    ["the sentence alone", { content: [SENTENCE] }],
    ["an error, even with a list", { isError: true, content: [SENTENCE], structuredContent: { windows: [WORD] } }],
    ["structured content without a list", { content: [{ type: "text", text: JSON.stringify({ windows: [WORD] }) }], structuredContent: { results: [CHROME] } }],
    ["the sentence with a bare structured array", { content: [SENTENCE], structuredContent: [WORD] }],
    ["a picture without a list", { content: [{ type: "image", data: "", mimeType: "image/png" }] }],
  ])("%s is refused", (_name, reply) => { expect(withoutBrowserRows(reply)).toBeNull(); });

  it("a JSON text without structured content is filtered", () => {
    expect(withoutBrowserRows({ content: [{ type: "text", text: JSON.stringify({ windows: [WORD, CHROME], frontmost: CHROME }) }] }))
      .toEqual({ content: [{ type: "text", text: JSON.stringify({ windows: [WORD] }) }] });
  });
});

// C4b (MAIN r418). The recording has two windows without a WM_CLASS, for which the real driver answers app_name "".
describe("the server's own read of a screen with nameless windows", () => {
  const rows = windowRows(recorded.list_windows);
  const at = (title: string) => { const row = recorded.list_windows.structuredContent.windows.find(item => item.title === title)!; return { pid: row.pid, window_id: row.window_id }; };
  it("lets the bot act on a named window", () => {
    expect(judgeWithRead("get_window_state", at("Shopping list"), rows)).toBe("send");
    expect(judgeWithRead("type_text", { pid: at("Shopping list").pid, text: "x" }, rows)).toBe("send");
  });
  it("refuses the nameless window and its process, and still names the browser", () => {
    expect(rows).not.toBeNull();
    expect(judgeWithRead("click", at("Plain no class"), rows)).toBe("unknown");
    expect(judgeWithRead("type_text", { pid: at("Plain no class").pid, text: "x" }, rows)).toBe("unknown");
    expect(judgeWithRead("click", at("Inbox - Google Chrome"), rows)).toBe("browser");
  });
});
