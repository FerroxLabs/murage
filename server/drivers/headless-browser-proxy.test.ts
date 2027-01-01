import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { startHeadlessEngine } from "./headless-browser-proxy.ts";
// SR23 (q1026-acpwarm): the never-spawned headless MCP proxy (createHeadlessBrowserProxy, runHeadlessBrowserProxy) is
// gone, and its rows with it, and so is the target guard only it started; what stays is the engine child the harness drives.

describe("real isolated engine subprocess", () => {
  it("uses exact environment, joins fragmented frames and confirms child close", async () => {
    const script = `let buf='';process.stdin.on('data',c=>{buf+=c;let n;while((n=buf.indexOf('\\n'))>=0){let m=JSON.parse(buf.slice(0,n));buf=buf.slice(n+1);let s=JSON.stringify({id:m.id,result:{session:process.env.AGENT_BROWSER_SESSION,keys:Object.keys(process.env).sort(),options:process.env.NODE_OPTIONS}});process.stdout.write(s.slice(0,8));process.stdout.write(s.slice(8)+'\\n');}});`;
    const forbiddenParent = {
      AGENT_BROWSER_CDP: "http://parent-browser.invalid",
      AGENT_BROWSER_PROFILE: "parent-private-profile",
      MURAGE_CONTROL_TOKEN: "parent-private-token",
      HEADLESS_PARENT_ONLY: "must-not-be-inherited",
    };
    const saved = Object.fromEntries(Object.keys(forbiddenParent).map(key => [key, process.env[key]]));
    Object.assign(process.env, forbiddenParent);
    try {
      // libuv supplies these required Windows variables even for env:{}:
      // https://github.com/libuv/libuv/blob/v1.51.0/src/win/process.c#L47-L59
      // An independent empty-env child establishes the exact subset added by
      // THIS runtime. Unknown variables are still rejected, never filtered away.
      const runtimeKeys = new Set(process.platform === "win32"
        ? ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"]
        : process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : []);
      const hide = Reflect.has(process, Symbol.for("murage.windowsHide.installed"))
        ? `--require=${JSON.stringify(fileURLToPath(new URL("../../shared/win-hide-child-process.cjs", import.meta.url)))}` : undefined;
      if (hide) runtimeKeys.add("NODE_OPTIONS");
      const { stdout } = await promisify(execFile)(process.execPath, ["-e", "process.stdout.write(JSON.stringify({keys:Object.keys(process.env).sort(),options:process.env.NODE_OPTIONS,uv:process.versions.uv}))"], {
        env: {}, windowsHide: true, encoding: "utf8", timeout: 5000,
      });
      const control = JSON.parse(stdout) as { keys: string[]; options?: string; uv: string };
      expect(control.options).toBe(hide);
      expect(control.uv).toBe(process.versions.uv);
      expect(control.keys.filter(key => !runtimeKeys.has(key))).toEqual([]);
      const client = startHeadlessEngine({ command: process.execPath, args: ["-e", script], env: { AGENT_BROWSER_SESSION: "isolated-fixture" } });
      try {
        const result = await client.request("tools/list") as { session: string; keys: string[]; options?: string };
        expect(result.session).toBe("isolated-fixture");
        expect(result.options).toBe(hide);
        expect(result.keys).toEqual([...control.keys, "AGENT_BROWSER_SESSION"].sort());
        for (const key of Object.keys(forbiddenParent)) expect(result.keys).not.toContain(key);
      } finally { await client.close(); }
      await expect(client.request("tools/list")).rejects.toThrow(/refused/u);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  it("withdraws a request with MCP notifications/cancelled naming its own id, and still waits for the peer", async () => {
    // The peer answers the withdrawn call only when the cancel arrives, and
    // echoes both the id it was working on and the notification it received.
    const script = `let buf='',held;process.stdin.on('data',c=>{buf+=c;let n;while((n=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,n));buf=buf.slice(n+1);if(m.method==='tools/call'&&m.params.name==='slow'){held=m.id;continue;}if(m.method==='notifications/cancelled'){process.stdout.write(JSON.stringify({id:held,result:{held,cancel:m}})+'\\n');continue;}if(m.id!==undefined)process.stdout.write(JSON.stringify({id:m.id,result:{}})+'\\n');}});`;
    const client = startHeadlessEngine({ command: process.execPath, args: ["-e", script], env: {} });
    try {
      await client.request("initialize");
      const stop = new AbortController();
      const call = client.request("tools/call", { name: "slow" }, { signal: stop.signal });
      await new Promise(resolve => setTimeout(resolve, 50));
      stop.abort();
      const echoed = await call as { held: number; cancel: { jsonrpc: string; id?: unknown; method: string; params: { requestId: unknown; reason?: unknown } } };
      expect(echoed.cancel.method).toBe("notifications/cancelled");
      expect(echoed.cancel.jsonrpc).toBe("2.0");
      expect(echoed.cancel).not.toHaveProperty("id");
      expect(echoed.cancel.params.requestId).toBe(echoed.held);
      // A signal that is already aborted never sends the request at all.
      await expect(client.request("tools/call", { name: "slow" }, { signal: AbortSignal.abort() })).rejects.toThrow();
    } finally { await client.close(); }
  });
  it("only a matching positive stop receipt completes a silent host action", async () => {
    const script = `
      const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0", id, result})+"\\n");
      let action, cancelled;
      require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const {id, method, params} = JSON.parse(line);
        if (method === "tools/call") action = id;
        if (method === "notifications/cancelled") cancelled = params.requestId;
        if (method !== "stop" || cancelled !== action) return;
        send(id + 1, {stopped:true});
        process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:action, error:{code:-32800,message:"cancelled"}})+"\\n");
        setTimeout(() => send(id, {stopped:true, at:Date.now()}), 100);
      });`;
    const client = startHeadlessEngine({ command: process.execPath, args: ["-e", script], env: {} });
    try {
      const stop = new AbortController();
      const action = client.request("tools/call", { name: "drag" }, { signal: stop.signal, timeoutMs: null });
      stop.abort();
      const outcome = await Promise.race([action.catch(() => "lost"), new Promise(resolve => setTimeout(() => resolve("silent"), 2000))]);
      expect(outcome).toMatchObject({ stopped: true, at: expect.any(Number) });
      expect(Date.now() - (outcome as { at: number }).at).toBeGreaterThanOrEqual(145);
    } finally { await client.close(); }
  });

  it("a request with no clock (a host computer action) outlives the 60 s watchdog, and a Stop still ends it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // the peer never answers an action
    const script = `let buf='';process.stdin.on('data',c=>{buf+=c;let n;while((n=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,n));buf=buf.slice(n+1);if(m.method==='initialize')process.stdout.write(JSON.stringify({id:m.id,result:{}})+'\\n');}});`;
    const client = startHeadlessEngine({ command: process.execPath, args: ["-e", script], env: {} });
    try {
      await client.request("initialize");
      const stop = new AbortController();
      let settled = false;
      const call = client.request("tools/call", { name: "long" }, { signal: stop.signal, timeoutMs: null });
      const outcome = call.then(() => "resolved", () => "rejected").finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);
      stop.abort();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await outcome).toBe("rejected");
    } finally { vi.useRealTimers(); await client.close(); }
  });
});

describe("closing the engine child", () => {
  it("does not wait for a daemon that still holds the stdio pipes", async () => {
    // the child exits at once; a grandchild keeps its inherited stdout open for 30 s, like the engine's daemon
    const script = `require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{windowsHide:true,stdio:["ignore","inherit","inherit"],detached:true}).unref();process.stdin.on("data",()=>{});process.stdin.on("end",()=>process.exit(0));`;
    const client = startHeadlessEngine({ command: process.execPath, args: ["-e", script], env: {} });
    const started = Date.now();
    await client.close();
    expect(Date.now() - started).toBeLessThan(4_000);
  });
});
