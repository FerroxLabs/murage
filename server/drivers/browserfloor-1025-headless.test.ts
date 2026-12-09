// q1025-browserfloor WF4 (MAIN-RULING :16421 (1), ASTRA :16414). Owners: built-in floor gate + headless proxy witnesses = q1025-browserfloor;
// rulings = MAIN. Driven through the headless proxy's own entry (createHeadlessBrowserProxy().handle, as runHeadlessBrowserProxy does for each
// stdio line); the declared fake is the agent-browser engine client only (no Chrome in the container). Its own file: a refused call seals the
// headless role for this process, so no other row may share it.
import { expect, it } from "vitest";
import { createHeadlessBrowserProxy } from "./headless-browser-proxy.ts";

const SPEC = { command: "/fixture/engine", args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_ENCRYPTION_KEY: "a".repeat(64) } };
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const said = (out: any) => (out?.result?.content ?? []).map((c: any) => String(c?.text ?? "")).join("\n");

function headless(snapshot: string, readHtml: () => Promise<string>, ownerTurn: boolean) {
  const sent: string[] = [];
  let held = false;
  const request = async (_method: string, params: any) => {
    const name = String(params?.name ?? "");
    if (name) sent.push(name.replace("agent_browser_", ""));
    if (name === "agent_browser_snapshot") return text(snapshot);
    if (name === "agent_browser_get_html") return text(await readHtml());
    return text(`did ${name}`);
  };
  const proxy = createHeadlessBrowserProxy({ authorize: async () => ({ spec: SPEC, held }), start: () => ({ request, close: async () => {} }), closeSession: async () => {}, ownerTurn } as never);
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => proxy.handle({ id: id++, method: "tools/call", params: { name, arguments: args } } as never);
  return { sent, call, hold: () => { held = true; } };
}

it("q1025-browserfloor WF4a: a focus read that throws keeps the card form the snapshot shows (owner turn, headless entry)", async () => {
  const page = headless('- textbox "Card number" [ref=e1]\n- button "Continue" [ref=e2]', async () => { throw new Error("fixture focus read failed"); }, true);
  await page.call("agent_browser_snapshot", {});
  const out = await page.call("agent_browser_press", { key: "Enter" });
  // Stopped by the card form (a submit into card fields), not by the failed read: a failed read alone passes on the owner's turn.
  expect(said(out)).toMatch(/^YOUR TURN: This step needs you in person \(.*\)\. The step submits a form that holds card fields\./);
  expect(page.sent).toEqual(["snapshot", "get_html"]);
});

it("q1025-browserfloor WF4b: authority revoked while the floor reads the target stops the dispatch (ASTRA :16414)", async () => {
  let page: ReturnType<typeof headless>;
  // Stop or a hand-over lands while the gate's element read is in flight.
  page = headless('- link "Next" [ref=e1]', async () => { page.hold(); return '<a href="/next">Next</a>'; }, true);
  await page.call("agent_browser_snapshot", {});
  const out = await page.call("agent_browser_click", { selector: "#next" });
  expect(page.sent, "the click never reaches the engine").toEqual(["snapshot", "get_html"]);
  expect(said(out)).toMatch(/refused or unavailable/);
});
