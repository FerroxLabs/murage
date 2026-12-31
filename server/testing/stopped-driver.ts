import { EventEmitter } from "node:events";
import { expect, vi } from "vitest";
import { createHostComputerBroker, createHostGateState, handleHostMessage } from "../host-computer-gate.ts";

// The utility process port, with a stand-in driver that answers only after cancellation.
export function stoppedDriver() {
  const state = createHostGateState();
  const port = Object.assign(new EventEmitter(), {
    postMessage: (message: object) => { handleHostMessage(message, broker, state); },
  });
  const broker = createHostComputerBroker(message => port.emit("message", message), () => ({
    async request(method, _, options) {
      if (method !== "tools/call") return {};
      return new Promise(resolve => {
        options!.signal!.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "stopped" }] }));
        sent();
      });
    },
    close: async () => {},
  }));
  let sent!: () => void;
  const started = new Promise<void>(resolve => { sent = resolve; });
  async function stop(generation: string) {
    const controller = new AbortController();
    const call = broker.dispatch({ command: "fixture", args: [], env: {}, generation }, "tools/call", { name: "click" }, () => true, controller.signal, { key: "turn", owner: "thread" });
    await started;
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: "cancelled", sent: true });
    await vi.advanceTimersByTimeAsync(40);
  }
  return { port, broker, stop };
}
