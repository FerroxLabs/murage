import { describe, expect, it } from "vitest";
import { listHeadlessBrowserTools, uploadToolEntry, validateHeadlessBrowserCall } from "./browser-engine-policy.ts";

describe("headless browser tool policy", () => {
  it("rejects forged scope, launch configuration and file destinations before dispatch", () => {
    for (const key of ["session", "namespace", "extraArgs", "restore", "restoreSave", "allowedDomains", "caCert", "headed", "webmcp", "path", "screenshotDir", "all"]) {
      expect(() => validateHeadlessBrowserCall("agent_browser_open", { [key]: "forged" })).toThrow("not permitted");
    }
    for (const name of ["eval", "tools_profiles", "profiles", "state_load", "download", "get_cdp_url", "wait_for_function"]) {
      expect(() => validateHeadlessBrowserCall(`agent_browser_${name}`, {})).toThrow("not permitted");
    }
    expect(() => validateHeadlessBrowserCall("agent_browser_screenshot", { path: "/tmp/overwrite" })).toThrow("not permitted");
    expect(() => validateHeadlessBrowserCall("agent_browser_close", { all: true })).toThrow("not permitted");
    expect(() => validateHeadlessBrowserCall("agent_browser_fill", { selector: "--session", text: "other" })).toThrow("invalid value");
  });
  it("validates pinned core argument shapes and preserves private HTTP needs", () => {
    const examples: [string, Record<string, unknown>][] = [
      ["open", { url: "http://127.0.0.1:8123/private" }], ["read", { url: "https://example.com", outline: true, llms: "index" }],
      ["snapshot", { interactive: true, depth: 3 }], ["click", { selector: "@e1", newTab: true }],
      ["fill", { selector: "#query", text: "hello" }], ["type", { selector: "@e2", text: "hello", delayMs: 5 }],
      ["press", { key: "Control+a" }], ["check", { selector: "#accept" }], ["select", { selector: "#choice", values: ["one"] }],
      ["scroll", { direction: "down", amount: 300 }], ["wait_for_url", { url: "**/done", waitTimeoutMs: 1000 }],
      ["wait_for_load", { state: "domcontentloaded" }], ["get_attr", { selector: "a", name: "href" }],
      ["tab_switch", { tab: "t1" }], ["screenshot", { format: "png", fullPage: true }], ["close", {}],
    ];
    for (const [name, args] of examples) expect(validateHeadlessBrowserCall(`agent_browser_${name}`, args)).toEqual({ name: `agent_browser_${name}`, arguments: args });
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hello", "example.com"]) {
      expect(() => validateHeadlessBrowserCall("agent_browser_open", { url })).toThrow("HTTP");
    }
    expect(() => validateHeadlessBrowserCall("agent_browser_select", { selector: "a", values: [] })).toThrow("invalid value");
    expect(() => validateHeadlessBrowserCall("agent_browser_click", {})).toThrow("missing");
    expect(() => validateHeadlessBrowserCall("agent_browser_snapshot", { depth: -1 })).toThrow("invalid value");
  });
  it("refuses an address with a sign-in in it on every tool that opens one, and says why", () => {
    for (const tool of ["open", "read", "tab_new"]) {
      for (const url of ["https://user:pass@example.com/", "https://token@example.com/", "http://user:pass@127.0.0.1:8123/"]) {
        expect(() => validateHeadlessBrowserCall(`agent_browser_${tool}`, { url }), `${tool} ${url}`).toThrow("must not hold a user name or password");
      }
      const url = "https://example.com/@user:pass/";
      expect(validateHeadlessBrowserCall(`agent_browser_${tool}`, { url })).toEqual({ name: `agent_browser_${tool}`, arguments: { url } });
    }
  });
  it("replaces upstream schema escape hatches with the exact allowlist", () => {
    const tools = listHeadlessBrowserTools([
      { name: "agent_browser_open", inputSchema: { properties: { session: {}, extraArgs: {}, url: {} } } },
      { name: "agent_browser_eval" }, { name: "agent_browser_close" }, { name: "agent_browser_open" },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(["agent_browser_open", "agent_browser_close"]);
    expect(tools[0].inputSchema).toEqual({ type: "object", properties: { url: { type: "string" } }, required: [], additionalProperties: false });
    expect((tools[1].inputSchema as { properties: unknown }).properties).toEqual({});
    expect(listHeadlessBrowserTools(null)).toEqual([]);
  });
  it("offers Murage's own upload tool, never the engine's: files and site only, and it names the frame limit", () => {
    expect(listHeadlessBrowserTools([{ name: "agent_browser_upload", inputSchema: { properties: { selector: {}, files: {}, extraArgs: {} } } }])).toEqual([]);
    expect(uploadToolEntry()).toMatchObject({ name: "agent_browser_upload", inputSchema: { required: ["files", "site"], additionalProperties: false } });
    expect(uploadToolEntry().description).toContain("a page with an embedded frame is closed to you");
    expect(uploadToolEntry().description).not.toContain("Nothing is submitted");
    const args = { files: ["/work/cv.pdf"], site: "jobs.example.com" };
    expect(validateHeadlessBrowserCall("agent_browser_upload", args).arguments).toEqual(args);
    expect(() => validateHeadlessBrowserCall("agent_browser_upload", { files: args.files })).toThrow("`site`");
    expect(() => validateHeadlessBrowserCall("agent_browser_upload", { ...args, files: [] })).toThrow("`files`");
    for (const key of ["selector", "session", "extraArgs"]) expect(() => validateHeadlessBrowserCall("agent_browser_upload", { ...args, [key]: "x" })).toThrow("not permitted");
  });
});
