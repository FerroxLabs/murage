// SE12 (MAIN-RULING :21880): an open project keeps its instructions in its brief's rules and nowhere else, so every
// group frame of an open project carries those rules as its bulletin: the PATCH answer, a later SSE frame, hydration
// and the team export. An ended project reads the room's own bulletin again (End wrote the rules back into it).
// A real server with its own data directory and free port (launchVerificationServer).
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

let fixture: VerificationServer, headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await fetch(`${fixture.info.url}/api/desktop-secret`).then((r) => r.json() as any);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60000);

afterAll(async () => {
  await fixture?.close();
});

/** An open project whose room bulletin was "Old rules" when it began; its instructions are then saved as "New rules". */
const savedProject = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name: `${name} lead` })).body.bot;
  const created = await api("POST", "/api/groups", {
    name, memberIds: [bot.id],
    setup: { bulletin: "Old rules", defaultResponder: { kind: "everyone" } },
    channelProject: { goal: "Ship the catalogue." },
  });
  expect(created.status).toBe(201);
  const id = created.body.group.id as string;
  const saved = await api("PATCH", `/api/groups/${id}`, { bulletin: "New rules" });
  expect(saved.status).toBe(200);
  return { id, bot, saved };
};

/** The next group frame for this room after `act`, read off the real event stream. */
const nextGroupFrame = async (id: string, act: () => Promise<unknown>) => {
  const stream: SseRecorder = await openSse(`${fixture.info.url}/api/events`, headers);
  try {
    await stream.until((frame) => frame.kind === "hello");
    await act();
    return (await stream.until((frame) => frame.kind === "group" && frame.group?.id === id)).group;
  } finally { stream.close(); }
};

it("the PATCH answer carries the saved instructions", async () => {
  const { saved } = await savedProject("Answer room");
  expect(saved.body.group.bulletin).toBe("New rules");
});

it("a later group frame (the read mark's broadcast) still carries the saved instructions", async () => {
  const { id } = await savedProject("Frame room");
  const frame = await nextGroupFrame(id, () => api("POST", `/api/groups/${id}/read`, { unread: true }));
  expect(frame.bulletin).toBe("New rules");
});

it("hydration carries the saved instructions", async () => {
  const { id } = await savedProject("Hydration room");
  const hydrated = (await api("GET", "/api/bots")).body.groups.find((group: any) => group.id === id);
  expect(hydrated.bulletin).toBe("New rules");
});

it("the team export carries the saved instructions", async () => {
  const { bot } = await savedProject("Export room");
  const preview = await api("POST", "/api/teams/export", { format: "package", action: "preview", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [] } });
  expect(preview.status).toBe(200);
  expect(preview.body.markdown).toContain("New rules");
  expect(preview.body.markdown).not.toContain("Old rules");
});

it("the zip package export carries the saved instructions", async () => {
  const { bot } = await savedProject("Zip room");
  const preview = await api("POST", "/api/packages/export", { action: "preview", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [] } });
  expect(preview.status).toBe(200);
  const manifest = preview.body.files.find((file: any) => file.path === "manifest.json")?.content ?? "";
  expect(manifest).toContain("New rules");
  expect(manifest).not.toContain("Old rules");
});

it("an ended project shows the text End wrote back, then the room's own later edits", async () => {
  const { id } = await savedProject("Ended room");
  const ended = await api("PATCH", `/api/groups/${id}`, { channelProject: null });
  expect(ended.body.group.bulletin).toBe("New rules");
  const edited = await api("PATCH", `/api/groups/${id}`, { bulletin: "Room rules" });
  expect(edited.body.group.bulletin).toBe("Room rules");
  const frame = await nextGroupFrame(id, () => api("POST", `/api/groups/${id}/read`, { unread: true }));
  expect(frame.bulletin).toBe("Room rules");
});
