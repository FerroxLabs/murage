import { openSqlite } from "../../sqlite-open.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createOpenCodeDriver } from "./opencode-go.ts";
import { resetVersionProbeBackoff } from "../isolation-cache.ts";
import { recordEvents } from "../../testing/events.ts";
import { NATIVE_DIR } from "../../config.ts";

it("persists only allowlisted categories from OpenCode stderr in both native sinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-private-"));
  const threadId = "opencode-private";
  const driver = createOpenCodeDriver(async () => ({ default: "fixture/mock", options: [{ id: "fixture/mock", label: "Mock" }] }));
  const instance = await driver.create({ instanceId: "private-process", displayName: undefined, enabled: true, environment: {
    HOME: root, OPENCODE_API_KEY: "local-fixture-only", FAKE_ACP_MODE: "opencode-private-stderr", FAKE_ACP_MODELS: "fixture/mock",
  }, config: { cli: fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url)), fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId, text: "offline", model: "fixture/mock", cwd: root });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: false });
    await instance.dispose();
    const native = await readFile(join(NATIVE_DIR, threadId + ".ndjson"), "utf8");
    const rows = native.trim().split("\n").map(line => JSON.parse(line));
    const stderr = rows.filter(row => row.msg?.type === "engine_stderr" || row.msg?.engineStderr);
    expect(stderr.some(row => row.msg?.type === "engine_stderr")).toBe(true);
    expect(stderr.some(row => row.msg?.engineStderr)).toBe(true);
    expect(JSON.stringify(stderr)).toContain("authentication");
    expect(native).not.toContain("fixturePrivate");
    expect(native).not.toContain("CredentialAlpha");
    expect(native).not.toContain("AI_APICallError");
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(root); }
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();

it.each(["1.15.11", "1.19.6"])("an empty OpenCode reply distinguishes a newer chat from other failures on %s", async version => {
  resetVersionProbeBackoff(); // The same fixture executable reports a different version in each case.
  const root = await mkdtemp(join(tmpdir(), "opencode-version-"));
  const file = join(root, "opencode.db");
  const db = openSqlite(file);
  try {
    db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, version TEXT NOT NULL)");
    db.prepare("INSERT INTO session VALUES (?, ?)").run("chat", "1.19.6");
    db.prepare("INSERT INTO session VALUES (?, ?)").run("another", "2.0.0");
  } finally { db.close(); }
  const driver = createOpenCodeDriver(async () => ({ default: "fixture/mock", options: [{ id: "fixture/mock", label: "Mock" }] }));
  const instance = await driver.create({ instanceId: "chat-version", displayName: undefined, enabled: true, environment: {
    HOME: root, OPENCODE_DB: file, FAKE_ACP_MODE: "empty-reply", FAKE_ACP_MODELS: "fixture/mock", FAKE_ACP_VERSION: version,
  }, config: { cli: fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url)), fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "chat-version", resumeCursor: "chat", text: "hello", model: "fixture/mock", cwd: root });
    await recorder.until(e => e.type === "turn.completed");
    const errors = recorder.events.flatMap(e => e.type === "runtime.error" ? [e.message] : []);
    expect(errors).toEqual([version === "1.15.11" ? "Update OpenCode to use this chat." :
      "OpenCode finished without a reply, an image or a tool result, so nothing came back."]);
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(root); }
});

it.each([
  ["1.15.11", "empty-reply", true],
  ["v1.15.11", "empty-reply", true],
  ["1.19.6", "empty-reply", false],
  ["1.15.12", "empty-reply", false],
  ["1.15.11-dev", "empty-reply", false],
  ["unknown", "empty-reply", false],
  ["1.15.11", "echo", false],
] as const)("fresh OpenCode %s with %s", async (version, mode, update) => {
  resetVersionProbeBackoff();
  const root = await mkdtemp(join(tmpdir(), "opencode-fresh-"));
  const driver = createOpenCodeDriver(async () => ({ default: "fixture/mock", options: [{ id: "fixture/mock", label: "Mock" }] }));
  const instance = await driver.create({ instanceId: "fresh", displayName: undefined, enabled: true, environment: {
    HOME: root, OPENCODE_DB: ":memory:", FAKE_ACP_MODE: mode, FAKE_ACP_MODELS: "fixture/mock", FAKE_ACP_VERSION: version,
  }, config: { cli: fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url)), fullAuto: false } });
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn({ threadId: "fresh", text: "hello", model: "fixture/mock", cwd: root });
    const done = await recorder.until(e => e.type === "turn.completed");
    const errors = recorder.events.filter(e => e.type === "runtime.error");
    if (mode === "echo") {
      expect(done).toMatchObject({ ok: true });
      expect(errors).toEqual([]);
    } else if (update) {
      expect(errors).toMatchObject([{ message: "Update OpenCode to use this chat.", errorKind: "opencode_update" }]);
      expect(done).toMatchObject({ ok: false, stopReason: "update_required" });
    } else {
      expect(errors.map(e => e.message)).toEqual(["OpenCode finished without a reply, an image or a tool result, so nothing came back."]);
      expect(errors[0]?.errorKind).toBeUndefined();
      expect(done).toMatchObject({ ok: false, stopReason: "empty_turn" });
    }
  } finally { recorder.stop(); await instance.dispose(); await removeTempDir(root); }
});
