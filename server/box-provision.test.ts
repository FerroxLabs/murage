import { errorTextCases, ERROR_TEXT_LEAK } from "./testing/error-text-fixtures.ts";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    if (host === "missing.example") throw new Error("no address");
    return (host === "mixed.example" ? ["1.1.1.1", "10.0.0.1"] : ["1.1.1.1"]).map(address => ({ address }));
  },
}));

type RequestRecord = { method: string; path: string; headers: IncomingMessage["headers"]; body: string };

describe("cloud computer provisioning cleanup", () => {
  let api: Server;
  let joinBox: typeof import("./box.ts").joinBox;
  let desktop: { vnc?: unknown; stream?: unknown } = {};
  let provisionBox: typeof import("./box.ts").provisionBox;
  let scenario: "rename-failure" | "existing-desktop-failure" | "new-desktop" = "rename-failure";
  const requests: RequestRecord[] = [];
  let bootstrapError: string | null = null;

  const nameFor = (botId: string) => {
    const prefix = botId.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, "");
    const hash = createHash("sha256").update(botId).digest("hex").slice(0, 6);
    return `muragebox-${prefix}-${hash}`;
  };

  beforeAll(async () => {
    api = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://box.test");
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push({ method: req.method ?? "GET", path: url.pathname, headers: req.headers, body });
        res.setHeader("content-type", "application/json");

        if (url.pathname === "/api/box/v1/boxes" && req.method === "GET") {
          const boxes =
            scenario === "existing-desktop-failure"
              ? [{ id: "existing-box", name: nameFor("existing-bot"), state: "ready" }]
              : [];
          res.writeHead(200).end(JSON.stringify({ ok: true, boxes }));
        } else if (url.pathname === "/api/box/v1/boxes" && req.method === "POST") {
          res.writeHead(201).end(JSON.stringify({ ok: true, box: { id: "new-box", state: "provisioning" } }));
        } else if (url.pathname === "/api/box/v1/boxes/new-box" && req.method === "PATCH") {
          if (scenario === "new-desktop") res.end(JSON.stringify({ ok: true }));
          else res.writeHead(500).end(JSON.stringify({ ok: false, message: "rename rejected" }));
        } else if (url.pathname === "/api/box/v1/boxes/new-box" && req.method === "GET") {
          res.end(JSON.stringify({ ok: true, box: { id: "new-box", state: "ready" } }));
        } else if (url.pathname === "/api/box/v1/boxes/new-box" && req.method === "DELETE") {
          res.writeHead(202).end(JSON.stringify({ ok: true, operationId: "delete-1" }));
        } else if (url.pathname === "/api/box/v1/boxes/existing-box" && req.method === "GET") {
          res.writeHead(200).end(
            JSON.stringify({ ok: true, box: { id: "existing-box", name: nameFor("existing-bot"), state: "ready" } }),
          );
        } else if (url.pathname.endsWith("/commands")) {
          res.writeHead(200).end(JSON.stringify({ ok: true, exitCode: bootstrapError === null ? 0 : 1, stdout: "bootstrapped", stderr: bootstrapError ?? "" }));
        } else if (url.pathname.endsWith("/desktop")) {
          const reply = url.searchParams.has("vnc") ? desktop.vnc : desktop.stream;
          if (reply) res.end(JSON.stringify(reply));
          else res.writeHead(500).end(JSON.stringify({ ok: false, message: "desktop unavailable" }));
        } else {
          res.writeHead(404).end(JSON.stringify({ ok: false, message: `unexpected ${req.method} ${url.pathname}` }));
        }
      });
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const port = (api.address() as any).port;
    vi.stubEnv("MURAGE_BOX_API", `http://127.0.0.1:${port}/api/box/v1`);
    vi.resetModules();
    ({ provisionBox, joinBox } = await import("./box.ts"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("permanently deletes a newly created box when naming fails", async () => {
    scenario = "rename-failure";
    requests.length = 0;

    await expect(provisionBox({ box: { token: "box_test" } } as any, "new-bot", "New Bot")).rejects.toThrow(
      /box naming failed: rename rejected/,
    );

    const removal = requests.find((request) => request.method === "DELETE");
    const creation = requests.find((request) => request.method === "POST" && request.path.endsWith("/boxes"));
    expect(JSON.parse(creation?.body ?? "{}")).toMatchObject({ noEnv: true });
    expect(removal?.path).toBe("/api/box/v1/boxes/new-box");
    expect(removal?.headers["x-ascii-confirm-delete"]).toBe("new-box");
  });

  it.each([
    ["vnc", { vnc: { desktopUrl: "/api/bots" } }, ["POST"]],
    ["stream", { stream: { url: "https://mixed.example" } }, ["POST", "POST"]],
    ["missing", {}, ["POST", "POST", "DELETE"]],
  ] as const)("rolls back only a missing provider link on a new Box (%s)", async (_, reply, methods) => {
    scenario = "new-desktop";
    requests.length = 0;
    desktop = reply;
    try {
      await expect(provisionBox({ box: { token: "fixture" } } as any, "panel", "Panel"))
        .rejects.toThrow(/desktop link could not be created/);
      const start = requests.findIndex(request => request.path.endsWith("/desktop"));
      expect(start).toBeGreaterThan(-1);
      expect(requests.slice(start).map(request => request.method)).toEqual(methods);
      if ("DELETE" === methods.at(-1)) expect(requests.at(-1)?.headers["x-ascii-confirm-delete"]).toBe("new-box");
    } finally { desktop = {}; }
  });

  it.each(errorTextCases())("redacts bootstrap stderr before the HTTP error cut: $name", async ({ raw, name }) => {
    scenario = "existing-desktop-failure";
    bootstrapError = raw;
    try {
      const error = await provisionBox({ box: { token: "box_test" } } as any, "existing-bot", "Existing Bot").catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).not.toMatch(ERROR_TEXT_LEAK);
      expect(message).toContain("box setup failed:");
      if (name === "short diagnostic") expect(message).toContain(raw);
      else expect(message).toContain("redacted");
    } finally { bootstrapError = null; }
  });

  it("never deletes a pre-existing box when a later step fails", async () => {
    scenario = "existing-desktop-failure";
    requests.length = 0;

    await expect(
      provisionBox({ box: { token: "box_test" } } as any, "existing-bot", "Existing Bot"),
    ).rejects.toThrow(/desktop link could not be created/);

    expect(requests.some((request) => request.method === "DELETE")).toBe(false);
  });

  it.each(["vnc", "stream"] as const)("checks the Box %s address before returning a live desktop", async (kind) => {
    scenario = "existing-desktop-failure";
    const cfg = { box: { token: "fixture" } } as any;
    vi.stubEnv("MURAGE_PUBLIC_ORIGIN", "https://home.example");
    try {
      const link = "https://desktop.example/view?mode=live#screen";
      for (const field of ["desktopUrl", "url"]) {
        for (const value of [link, "/api/bots", "//desktop.example", "http://desktop.example", "https://localhost.",
          "https://127.1", "https://[::1]", "https://[::ffff:10.0.0.1]", "https://192.168.1.1", "https://[fd00::1]",
          "https://mixed.example", "https://missing.example", "https://murage.ai", "https://app.murage.ai./api",
          "https://home.example/api", "https://user@desktop.example", { url: link }]) {
          desktop = { [kind]: { [field]: value } };
          const result = await joinBox(cfg, "existing-bot");
          expect.soft(result.joinUrl, field + " " + String(value)).toBe(value === link ? link : null);
        }
      }
      desktop = { [kind]: { desktopUrl: "/api/bots" } };
      await expect(provisionBox(cfg, "existing-bot", "Existing Bot")).rejects.toThrow(/desktop link could not be created/);
    } finally {
      desktop = {};
      vi.unstubAllEnvs();
    }
  });
});
