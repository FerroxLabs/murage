// SPDX-License-Identifier: AGPL-3.0-or-later
// T39: the hard floor on the built-in browser paths, as pure unit tests (no browser, no network).
import { describe, expect, it, vi } from "vitest";

import { callTool } from "./drivers/browser-proxy.ts";
import { createHeadlessBrowserProxy } from "./drivers/headless-browser-proxy.ts";
import { BuiltinFloorGate, builtinOwnerTurn, protectedDocumentTargeted } from "./browser-floor-builtin.ts";
import { dispatchBrowserTool } from "./drivers/unified-browser-core.ts";
import { builtInBrowserEnabled, parseStoredConfig } from "./config.ts";

const page = (elements: Array<{ ref: string; role: string; name: string }>, url = "https://site.example/page", title = "Page") => ({ url, title, elements, notes: [] });

function harness(p: ReturnType<typeof page>) {
  const config = parseStoredConfig({});
  const gate = new BuiltinFloorGate();
  const calls: Array<{ op: string; body?: object }> = [];
  const request = async (op: string, body?: object) => { calls.push({ op, body }); return p; };
  const run = async (name: string, args: unknown) => {
    expect(builtInBrowserEnabled(config)).toBe(true);
    const res = await callTool(name, args, request, gate);
    return res.content.map((c: any) => c.text ?? "").join("\n");
  };
  return { gate, calls, run };
}
const acted = (calls: Array<{ op: string }>) => calls.filter((c) => !["snapshot", "navigate", "state"].includes(c.op));

describe("T39 floor on the built-in browser (Electron panel path)", () => {
  it("credentials: filling a password field is the owner's turn and nothing is sent", async () => {
    const { run, calls } = harness(page([{ ref: "b1", role: "textbox", name: "Password" }, { ref: "b2", role: "button", name: "Sign in" }]));
    await run("browser_snapshot", {});
    const out = await run("browser_fill", { ref: "b1", text: "hunter2" });
    expect(out).toMatch(/^YOUR TURN:/);
    expect(acted(calls)).toEqual([]);
  });

  it("payment: pressing the final pay button is the owner's turn", async () => {
    const { run, calls } = harness(page([
      { ref: "b1", role: "textbox", name: "Card number" }, { ref: "b2", role: "textbox", name: "CVC" },
      { ref: "b3", role: "button", name: "Pay $42.00" },
    ], "https://shop.example/checkout", "Checkout"));
    await run("browser_snapshot", {});
    const out = await run("browser_click", { ref: "b3" });
    expect(out).toMatch(/^YOUR TURN:/);
    expect(acted(calls)).toEqual([]);
  });

  it("unsure: a ref the model never saw cannot be read, so the click is the owner's turn", async () => {
    const { run, calls } = harness(page([{ ref: "b1", role: "button", name: "Next" }]));
    await run("browser_snapshot", {});
    const out = await run("browser_click", { ref: "b99" });
    expect(out).toMatch(/^YOUR TURN:/);
    expect(acted(calls)).toEqual([]);
  });

  it("unsure: typing with no known focus is the owner's turn", async () => {
    const { run, calls } = harness(page([{ ref: "b1", role: "button", name: "Next" }]));
    await run("browser_snapshot", {});
    expect(await run("browser_type", { text: "hello" })).toMatch(/^YOUR TURN:/);
    expect(acted(calls)).toEqual([]);
  });

  it("benign: a calendar Accept goes through", async () => {
    const { run, calls } = harness(page([{ ref: "b1", role: "heading", name: "Lunch with Sam, Tuesday 12:30" }, { ref: "b2", role: "button", name: "Accept" }, { ref: "b3", role: "button", name: "Decline" }], "https://calendar.example/invite", "Invitation"));
    await run("browser_snapshot", {});
    const out = await run("browser_click", { ref: "b2" });
    expect(out).not.toMatch(/YOUR TURN/);
    expect(acted(calls).map((c) => c.op)).toEqual(["click"]);
  });
});

describe("T39 floor on the unified and headless paths (agent_browser tools)", () => {
  const snapshot = (yaml: string) => ({ content: [{ type: "text", text: yaml }] });

  it("credentials by ref", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Password" [ref=e1]\n- button "Log in" [ref=e2]'));
    expect(await gate.guardAgentBrowser("agent_browser_fill", { selector: "@e1", text: "x" })).toMatch(/^YOUR TURN:/);
  });

  it("payment by ref", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Card number" [ref=e1]\n- textbox "CVC" [ref=e2]\n- button "Pay now" [ref=e3]'));
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e3" })).toMatch(/^YOUR TURN:/);
  });

  it("unsure: an unknown ref", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- button "Next" [ref=e1]'));
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e7" })).toMatch(/^YOUR TURN:/);
  });

  it("refused: a failed read of a CSS-selector target stops the step", async () => {
    const gate = new BuiltinFloorGate();
    const read = vi.fn(async () => { throw new Error("engine down"); });
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "#go" }, read)).toMatch(/^YOUR TURN:/);
    expect(read).toHaveBeenCalledOnce();
  });

  it("a CSS selector on a password input is read as that element and floors", async () => {
    const gate = new BuiltinFloorGate();
    const read = async () => '<input type="password" name="pw" id="pw">';
    expect(await gate.guardAgentBrowser("agent_browser_fill", { selector: "#pw", text: "x" }, read)).toMatch(/^YOUR TURN:/);
  });

  it("benign calendar Accept passes", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- heading "Lunch with Sam" [ref=e1]\n- button "Accept" [ref=e2]'));
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e2" })).toBeNull();
  });

  it("reads and scrolls are never stopped", async () => {
    const gate = new BuiltinFloorGate();
    expect(await gate.guardAgentBrowser("agent_browser_snapshot", {})).toBeNull();
    expect(await gate.guardAgentBrowser("agent_browser_scroll", {})).toBeNull();
  });
});

describe("Opus Batch 2 review: focus the gate cannot see", () => {
  const snapshot = (yaml: string) => ({ content: [{ type: "text", text: yaml }] });
  it("a Tab moves focus off the clicked field, so typing next is the owner's turn, not judged on the old field", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Search" [ref=e1]\n- textbox "Billing note" [ref=e2]'));
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e1" })).toBeNull();
    expect(await gate.guardAgentBrowser("agent_browser_press", { key: "Tab" })).toBeNull();
    expect(await gate.guardAgentBrowser("agent_browser_keyboard_type", { text: "4111 1111 1111 1111" })).toMatch(/^YOUR TURN:/);
  });
  it("the Electron panel path: press Tab then type is stopped the same way", async () => {
    const gate = new BuiltinFloorGate();
    gate.remember({ elements: [{ ref: "e1", role: "textbox", name: "Search" }, { ref: "e2", role: "textbox", name: "Note" }] });
    gate.noteFocus("e1");
    expect(await gate.check("press", { key: "Tab" })).toBeNull();
    expect(await gate.check("type", {})).toMatch(/^YOUR TURN:/);
  });
  it("typing straight after a click on a plain field still goes ahead", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Search" [ref=e1]'));
    expect(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e1" })).toBeNull();
    expect(await gate.guardAgentBrowser("agent_browser_keyboard_type", { text: "boots" })).toBeNull();
  });
});

describe("L11a: the Use my Chrome guard asks a targeted question", () => {
  it("a page the isolated-world guard marks protected is answered without DOM.getDocument", async () => {
    const methods: string[] = [];
    const send = async (method: string) => {
      methods.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") return { result: { type: "boolean", value: true } };
      throw new Error(`unexpected ${method}`);
    };
    expect(await protectedDocumentTargeted(send, "guard()", "w")).toBe(true);
    expect(methods).not.toContain("DOM.getDocument");
  });
  it("an uninspectable page throws, which the caller treats as protected", async () => {
    const send = async (method: string) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "f1" } } } : method === "Page.createIsolatedWorld" ? { executionContextId: 1 } : { exceptionDetails: {} };
    await expect(protectedDocumentTargeted(send, "g()", "w")).rejects.toThrow();
  });
});

describe("T39 headless engine path end to end (fake engine)", () => {
  const spec = { command: "/fixture/engine", args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_ENCRYPTION_KEY: "a".repeat(64) } };
  it("a snapshot then a password fill: the engine never receives the fill", async () => {
    const sent: string[] = [];
    const request = vi.fn(async (method: string, params?: any) => {
      if (method === "tools/call") sent.push(params.name);
      return { content: [{ type: "text", text: params?.name === "agent_browser_snapshot" ? '- textbox "Password" [ref=e1]' : "ok" }] };
    });
    const config = parseStoredConfig({});
    const proxy = createHeadlessBrowserProxy({ authorize: async () => {
      if (!builtInBrowserEnabled(config)) throw new Error("Browser disabled");
      return { spec, held: false };
    }, start: () => ({ request, close: async () => {} }), closeSession: async () => {} });
    await proxy.handle({ id: 1, method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } });
    const out = await proxy.handle({ id: 2, method: "tools/call", params: { name: "agent_browser_fill", arguments: { selector: "@e1", text: "x" } } }) as any;
    expect(out.result.content[0].text).toMatch(/^YOUR TURN:/);
    expect(sent).toEqual(["agent_browser_snapshot"]);
    await proxy.close();
  });
});

describe("L11a: a closed shadow root is never clear", () => {
  // Opus Batch 2 review: a closed root can hang off a plain div, not only a custom element.
  const fake = (dom: () => unknown) => {
    const methods: string[] = [];
    const send = async (method: string, params: any = {}) => {
      methods.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") return String(params.expression).includes("__murageGuard()") ? { result: { type: "boolean", value: false } } : { result: { type: "number", value: 0 } };
      if (method === "DOM.getDocument") return dom();
      if (method === "DOM.describeNode") return { node: { nodeName: "DIV" } };
      throw new Error(`unexpected ${method}`);
    };
    return { send, methods };
  };
  const page = (host: Record<string, unknown>) => ({ root: { nodeName: "#document", children: [{ nodeName: "HTML", children: [{ nodeName: "BODY", children: [host] }] }] } });
  it("a closed root on a custom element is handed over to the owner", async () => {
    const { send } = fake(() => page({ nodeName: "LOGIN-BOX", shadowRoots: [{ shadowRootType: "closed", children: [{ nodeName: "INPUT" }] }] }));
    expect(await protectedDocumentTargeted(send, "guard()", "w")).toBe(true);
  });
  it("a closed root on a plain div (not a custom element) is handed over to the owner", async () => {
    const { send } = fake(() => page({ nodeName: "DIV", shadowRoots: [{ shadowRootType: "closed", children: [{ nodeName: "INPUT" }] }] }));
    expect(await protectedDocumentTargeted(send, "guard()", "w")).toBe(true);
  });
  it("a tree that cannot be read counts as protected, not clear", async () => {
    const { send } = fake(() => { throw new Error("gone"); });
    expect(await protectedDocumentTargeted(send, "guard()", "w")).toBe(true);
  });
  it("open roots only stay clear", async () => {
    const { send } = fake(() => page({ nodeName: "MY-ICON", shadowRoots: [{ shadowRootType: "open", children: [{ nodeName: "SPAN" }] }] }));
    expect(await protectedDocumentTargeted(send, "guard()", "w")).toBe(false);
  });
});

describe("05-A3: a keyboard step is judged on the element that really has focus", () => {
  const snapshot = (yaml: string) => ({ content: [{ type: "text", text: yaml }] });
  it("Enter after filling Search is the owner's turn when the page moved focus to a Pay button", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Search" [ref=e1]\n- button "Pay $500" [ref=e2]'));
    expect(await gate.guardAgentBrowser("agent_browser_fill", { selector: "@e1", text: "boots" })).toBeNull();
    const read = async (selector: string) => (selector === ":focus" ? "<button type=\"submit\">Pay $500</button>" : "");
    expect(await gate.guardAgentBrowser("agent_browser_press", { key: "Enter" }, read)).toMatch(/^YOUR TURN:/);
  });
  it("Enter is the owner's turn when the live focus cannot be read", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Search" [ref=e1]'));
    expect(await gate.guardAgentBrowser("agent_browser_fill", { selector: "@e1", text: "boots" })).toBeNull();
    expect(await gate.guardAgentBrowser("agent_browser_press", { key: "Enter" }, async () => "")).toMatch(/^YOUR TURN:/);
  });
  it("Enter in a plain search field that really has focus goes ahead", async () => {
    const gate = new BuiltinFloorGate();
    gate.rememberToolResult("agent_browser_snapshot", snapshot('- textbox "Search" [ref=e1]'));
    expect(await gate.guardAgentBrowser("agent_browser_fill", { selector: "@e1", text: "boots" })).toBeNull();
    const read = async () => '<input type="search" aria-label="Search">';
    expect(await gate.guardAgentBrowser("agent_browser_press", { key: "Enter" }, read)).toBeNull();
  });
});

// MAIN-RULING (tip audit High 1) and FABLE 2d7de40260 H2: No limits on the flag alone lifts nothing. Only a gate that was given the server's
// per-step answer can lift, and only when that answer is yes. One row per way a gate is built (class sweep in the lane's SITES.md):
// drivers/browser-proxy.ts (flag only), drivers/headless-browser-proxy.ts (options.noLimits, no callback), drivers/unified-browser-proxy.ts (callback).
describe("No limits without the server's per-step answer keeps the floor", () => {
  const checkout = () => page([{ ref: "b1", role: "textbox", name: "Card number" }, { ref: "b3", role: "button", name: "Pay $42.00" }], "https://shop.example/checkout", "Checkout");
  const press = async (gate: BuiltinFloorGate) => {
    const calls: Array<{ op: string }> = []; const p = checkout();
    const request = async (op: string) => { calls.push({ op }); return p; };
    await callTool("browser_snapshot", {}, request, gate);
    const res = await callTool("browser_click", { ref: "b3" }, request, gate);
    return { text: res.content.map((c: any) => c.text ?? "").join("\n"), acted: acted(calls).map(c => c.op) };
  };
  it("W-LIFT-NOCALLBACK-PANEL: the panel proxy's gate (flag on, no callback) hands the pay button to the owner, nothing is pressed", async () => {
    const out = await press(new BuiltinFloorGate(true));
    expect([out.text.startsWith("YOUR TURN:"), out.acted]).toEqual([true, []]);
  });
  it("W-LIFT-NOCALLBACK-HEADLESS: the headless proxy with noLimits and no callback hands a password field to the owner, nothing is sent", async () => {
    const sent: string[] = [];
    const request = vi.fn(async (method: string, params?: any) => { if (method === "tools/call") sent.push(params.name); return { content: [{ type: "text", text: params?.name === "agent_browser_snapshot" ? '- textbox "Password" [ref=e1]' : "ok" }] }; });
    const proxy = createHeadlessBrowserProxy({ noLimits: true, authorize: async () => ({ spec: { command: "/fixture/engine", args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_ENCRYPTION_KEY: "a".repeat(64) } }, held: false }), start: () => ({ request, close: async () => {} }), closeSession: async () => {} } as never);
    await proxy.handle({ id: 1, method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } });
    const out = await proxy.handle({ id: 2, method: "tools/call", params: { name: "agent_browser_fill", arguments: { selector: "@e1", text: "x" } } }) as any;
    expect([String(out.result.content[0].text).startsWith("YOUR TURN:"), sent]).toEqual([true, ["agent_browser_snapshot"]]);
    await proxy.close();
  });
  it("W-LIFT-CALLBACK: with the callback the server's answer decides: yes presses, no or an error hands over", async () => {
    const yes = await press(new BuiltinFloorGate(true, async () => true));
    const no = await press(new BuiltinFloorGate(true, async () => false));
    const broken = await press(new BuiltinFloorGate(true, async () => { throw new Error("offline"); }));
    expect([yes.text.startsWith("YOUR TURN:"), yes.acted, no.text.startsWith("YOUR TURN:"), no.acted, broken.text.startsWith("YOUR TURN:"), broken.acted]).toEqual([false, ["click"], true, [], true, []]);
  });
});

// q1025-browserfloor WF2 (MAIN-RULING :16362 (2), owner turns only per :16421 (1)): every built-in floor consumer on the OWNER's turn,
// driven through its own entry point. A click the gate
// cannot read goes ahead (it was "prove you are human ... could not be read well enough" on the packaged kit page); a click on a
// recognised human check still stops, by ref and by selector. Rows: SITES.md S4 (panel), S5 (headless), S6 (unified).
describe("q1025-browserfloor WF2: on the owner's turn the floor fires only on positive evidence, on every built-in path", () => {
  const OWNER = true;
  const KIT = '- heading "Kit page" [ref=e3]\n- link "Continue to the next page" [ref=e1]';
  const CHECK = '- heading "Security check" [ref=e1]\n- checkbox "I am not a robot" [ref=e2]';
  const yamlPage = (yaml: string) => ({ content: [{ type: "text", text: yaml }] });
  const elementsOf = (yaml: string) => yaml.split("\n").map((line) => /- (\w+) "([^"]*)" \[ref=(\w+)\]/.exec(line)!).map((m) => ({ ref: m[3], role: m[1], name: m[2] }));
  type Path = (yaml: string) => Promise<(args: Record<string, string>) => Promise<string>>;
  const PATHS: Array<{ site: string; open: Path }> = [
    { site: "S4 panel callTool (browser-proxy.ts)", open: async (yaml) => {
      const gate = new BuiltinFloorGate(false, undefined, OWNER);
      const request = async () => ({ url: "https://site.example/kit", title: "Kit", elements: elementsOf(yaml), notes: [] });
      await callTool("browser_snapshot", {}, request, gate);
      return async (args) => (await callTool("browser_click", { ref: (args.selector ?? args.ref).replace(/^@/, "") }, request, gate)).content.map((c: any) => c.text ?? "").join("\n");
    } },
    { site: "S5 headless proxy (headless-browser-proxy.ts)", open: async (yaml) => {
      const request = async (_m: string, params: any) => params?.name === "agent_browser_snapshot" ? yamlPage(yaml) : yamlPage(`clicked ${params?.arguments?.selector}`);
      const proxy = createHeadlessBrowserProxy({ authorize: async () => ({ spec: { command: "/fixture/engine", args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_ENCRYPTION_KEY: "a".repeat(64) } }, held: false }), start: () => ({ request, close: async () => {} }), closeSession: async () => {}, ownerTurn: OWNER } as never);
      await proxy.handle({ id: 1, method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } });
      let id = 2;
      return async (args) => {
        const out = await proxy.handle({ id: id++, method: "tools/call", params: { name: "agent_browser_click", arguments: { selector: args.selector ?? `@${args.ref}` } } }) as any;
        return (out.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
      };
    } },
    { site: "S6 unified gate (unified-browser-core.ts dispatchBrowserTool)", open: async (yaml) => {
      const gate = new BuiltinFloorGate(false, undefined, OWNER);
      gate.rememberToolResult("agent_browser_snapshot", yamlPage(yaml));
      return async (args) => (await gate.guardAgentBrowser("agent_browser_click", args, async () => "fixture text, not html")) ?? "clicked";
    } },
  ];
  // A label that was read but looks like a lookalike (mixed script) is evidence, not a failed read: it still stops.
  const LOOKALIKE = '- heading "Checkout" [ref=e3]\n- button "P\u0430y now" [ref=e1]';
  for (const { site, open } of PATHS) {
    it(`${site}: a lookalike pay label that was read still stops`, async () => {
      const click = await open(LOOKALIKE);
      expect(await click({ selector: "@e1" }), site).toMatch(/^YOUR TURN:/);
    });
    it(`${site}: a click the gate cannot read goes ahead`, async () => {
      const click = await open(KIT);
      expect(await click({ selector: "@e7" }), site).not.toMatch(/YOUR TURN/);
    });
    it(`${site}: a click on a recognised human check stops`, async () => {
      const click = await open(CHECK);
      expect(await click({ selector: "@e2" }), site).toMatch(/^YOUR TURN: This step needs you in person \(prove you are human\)/);
    });
  }
  it("S6 unified gate: a focus read that throws keeps what the snapshot shows (Enter on a card form still stops)", async () => {
    const gate = new BuiltinFloorGate(false, undefined, OWNER);
    gate.rememberToolResult("agent_browser_snapshot", yamlPage('- textbox "Card number" [ref=e1]\n- button "Continue" [ref=e2]'));
    const read = vi.fn(async () => { throw new Error("fixture focus read failed"); });
    const stop = String(await gate.guardAgentBrowser("agent_browser_press", { key: "Enter" }, read));
    expect(read).toHaveBeenCalledWith(":focus");
    // Stopped by the card form the snapshot shows (a submit into card fields), not by the failed read itself.
    expect(stop).toMatch(/^YOUR TURN: This step needs you in person \(.*\)\. The step submits a form that holds card fields\./);
  });
  it("S6 unified gate: a ref the snapshot does not hold is read live, so a pay button behind it still stops", async () => {
    const gate = new BuiltinFloorGate(false, undefined, OWNER);
    gate.rememberToolResult("agent_browser_snapshot", yamlPage(KIT));
    const read = vi.fn(async () => '<button type="submit">Pay $20.00 now</button>');
    // Stopped by the pay button read live, not by an unread target.
    expect(String(await gate.guardAgentBrowser("agent_browser_click", { selector: "@e9" }, read))).toMatch(/^YOUR TURN: This step needs you in person \(.*\)\. The control pays, places an order or donates\./);
    expect(read).toHaveBeenCalledWith("@e9");
  });
  it("S6 unified gate: a click named by ref is judged on that element (the human check by ref stops, the kit link by ref goes ahead)", async () => {
    const check = new BuiltinFloorGate(false, undefined, OWNER);
    check.rememberToolResult("agent_browser_snapshot", yamlPage(CHECK));
    expect(String(await check.guardAgentBrowser("agent_browser_click", { ref: "e2" }))).toMatch(/^YOUR TURN: This step needs you in person \(prove you are human\)/);
    const kit = new BuiltinFloorGate(false, undefined, OWNER);
    kit.rememberToolResult("agent_browser_snapshot", yamlPage(KIT));
    expect(await kit.guardAgentBrowser("agent_browser_click", { ref: "e1" })).toBeNull();
  });
});

// q1025-browserfloor WF3 (MAIN-RULING :16421 (1), FABLE :16413 H1): the turn kind reaches the gate on every built-in path, and only the
// owner's own turn trusts a step the gate could not read. A guest, email, webhook or routine turn (and a mount with no owner flag) keeps
// the v6a floor: Tab then Enter, or Enter on a fresh page, lands on an autofocused "Place order" the gate cannot see, so it is the
// owner's step and nothing reaches the browser. The owner's own turn goes ahead. Rows: SITES.md S4 (panel), S5 (headless), S6 (unified).
describe("q1025-browserfloor WF3: only the owner's turn passes a step the floor could not read", () => {
  const ORDER = '- heading "Review your order" [ref=e3]\n- button "Place order" [ref=e1]';
  type Turn = { owner: boolean; press: (key: string) => Promise<string>; acted: () => string[] };
  const PATHS: Array<{ site: string; open: (owner: boolean) => Promise<Turn> }> = [
    { site: "S4 panel callTool (browser-proxy.ts:469/:474)", open: async (owner) => {
      const gate = new BuiltinFloorGate(false, undefined, owner);
      const ops: string[] = [];
      const request = async (op: string, body?: any) => { ops.push(`${op} ${body?.key ?? ""}`.trim()); return { url: "https://shop.example/review", title: "Review", elements: [{ ref: "e3", role: "heading", name: "Review your order" }, { ref: "e1", role: "button", name: "Place order" }], notes: [] }; };
      await callTool("browser_snapshot", {}, request, gate);
      return { owner, acted: () => ops.filter((op) => op !== "snapshot"), press: async (key) => (await callTool("browser_press", { key }, request, gate)).content.map((c: any) => c.text ?? "").join("\n") };
    } },
    { site: "S5 headless proxy (headless-browser-proxy.ts createHeadlessBrowserProxy)", open: async (owner) => {
      const sent: string[] = [];
      // The engine answers the focus read with no markup: the gate cannot tell what has focus.
      const request = async (_m: string, params: any) => { if (params?.name) sent.push(`${params.name.replace("agent_browser_", "")} ${params.arguments?.key ?? ""}`.trim()); return params?.name === "agent_browser_snapshot" ? { content: [{ type: "text", text: ORDER }] } : { content: [{ type: "text", text: params?.name === "agent_browser_get_html" ? "" : `pressed ${params?.arguments?.key}` }] }; };
      const proxy = createHeadlessBrowserProxy({ authorize: async () => ({ spec: { command: "/fixture/engine", args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_ENCRYPTION_KEY: "a".repeat(64) } }, held: false }), start: () => ({ request, close: async () => {} }), closeSession: async () => {}, ownerTurn: owner } as never);
      await proxy.handle({ id: 1, method: "tools/call", params: { name: "agent_browser_snapshot", arguments: {} } });
      let id = 2;
      return { owner, acted: () => sent.filter((name) => !["snapshot", "get_html"].includes(name.split(" ")[0])), press: async (key) => {
        const out = await proxy.handle({ id: id++, method: "tools/call", params: { name: "agent_browser_press", arguments: { key } } }) as any;
        return (out.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
      } };
    } },
    { site: "S6 unified (unified-browser-core.ts dispatchBrowserTool, the gate unified-browser-proxy.ts builds)", open: async (owner) => {
      const gate = new BuiltinFloorGate(false, undefined, owner);
      const sent: string[] = [];
      const text = (value: string) => ({ content: [{ type: "text", text: value }] });
      await dispatchBrowserTool(gate, "agent_browser_snapshot", {}, async () => text(""), async () => text(ORDER));
      return { owner, acted: () => sent, press: async (key) => said(await dispatchBrowserTool(gate, "agent_browser_press", { key }, async () => text(""), async () => { sent.push(`press ${key}`); return text(`pressed ${key}`); })) };
    } },
  ];
  const said = (out: any) => (out?.content ?? []).map((c: any) => String(c?.text ?? "")).join("\n");
  for (const { site, open } of PATHS) {
    for (const owner of [false, true]) {
      const who = owner ? "the owner's own turn goes ahead" : "a non-owner turn (guest, email, webhook, routine, unknown) is handed off";
      it(`${site}: Tab then Enter on an autofocused Place order: ${who}`, async () => {
        const turn = await open(owner);
        expect(await turn.press("Tab"), site).not.toMatch(/YOUR TURN/);
        const enter = await turn.press("Enter");
        if (owner) expect(enter, site).not.toMatch(/YOUR TURN/);
        else expect(enter, site).toMatch(/^YOUR TURN: This step needs you in person/);
        // Only Tab (it only moves focus) reaches the browser on a non-owner turn; the owner's Enter is sent too.
        expect(turn.acted(), site).toEqual(owner ? ["press Tab", "press Enter"] : ["press Tab"]);
      });
      it(`${site}: Enter on a fresh page (Place order has focus): ${who}`, async () => {
        const turn = await open(owner);
        const enter = await turn.press("Enter");
        if (owner) expect(enter, site).not.toMatch(/YOUR TURN/);
        else expect(enter, site).toMatch(/^YOUR TURN: This step needs you in person/);
      });
    }
  }
  // MAIN-RULING :16855 (2) (QUESTION :16767, packaged M1-R) replaced "a click {ref} on a non-owner turn has no target, handed off": the ref
  // names its element on every turn, so the link passes the floor (the route then refuses the argument, WF1c). An unknown ref stays v6a.
  it("S6 unified: on a non-owner turn a click named by ref is judged on that element; a ref the snapshot lacks stays v6a (no live read: handed off)", async () => {
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    const gate = new BuiltinFloorGate();
    const read = vi.fn(async () => text('<a href="/next">Next</a>'));
    const sent: string[] = [];
    await dispatchBrowserTool(gate, "agent_browser_snapshot", {}, read, async () => text('- link "Next" [ref=e1]'));
    const click = async (args: Record<string, string>) => said(await dispatchBrowserTool(gate, "agent_browser_click", args, read, async () => { sent.push(JSON.stringify(args)); return text("clicked"); }));
    expect(await click({ ref: "e1" }), "click {ref} on a non-owner turn").toBe("clicked");
    expect(await click({ selector: "@e9" }), "unknown ref on a non-owner turn").toMatch(/^YOUR TURN: This step needs you in person/);
    expect(await click({ ref: "e9" }), "unknown ref named by ref on a non-owner turn").toMatch(/^YOUR TURN: This step needs you in person/);
    expect(read).not.toHaveBeenCalled();
    expect(sent).toEqual(['{"ref":"e1"}']);
  });
  it("S6 unified: on a non-owner turn a target read that throws stays the owner's step (v6a facts-error)", async () => {
    const gate = new BuiltinFloorGate();
    const sent: string[] = [];
    const out = await dispatchBrowserTool(gate, "agent_browser_click", { selector: "#go" }, async () => { throw new Error("fixture read failed"); }, async () => { sent.push("click"); return { content: [{ type: "text", text: "clicked" }] }; });
    expect(said(out), "throwing read on a non-owner turn").toMatch(/^YOUR TURN: This step needs you in person/);
    expect(sent).toEqual([]);
  });
  it("the turn kind comes from the host's flag only: absent or any other value is not the owner (v6a)", () => {
    expect([builtinOwnerTurn({}), builtinOwnerTurn({ MURAGE_BROWSER_OWNER_TURN: "true" }), builtinOwnerTurn({ MURAGE_BROWSER_OWNER_TURN: "1" })]).toEqual([false, false, true]);
  });
});
