// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR16 (3), MAIN-RULING :21285: a phone removal owed to the relay in a backup, whose binding this install already deleted,
// is SENT after the restore. Before, the restore held it and only removing that binding again could release it, which can
// never happen (drop() deletes the binding in the same write that owes the removal), so the relay kept the removed phone.
// Entry: the real restore preparation (prepareInstallationRestore -> fenceRestoredSql) and the real sweep with the real relay
// client; only the relay's HTTP answer is a fixture.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { writeInstallationArchive } from "./installation-archive.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { initializeMobilePush, PushStore } from "./mobile-push-store.ts";
import { createRelayClient, sweepRelayRemovals } from "./mobile-push-relay.ts";

const OLD = "0b2a5c1e-4d3f-4e6a-8b7c-9d0e1f2a3b4c", LIVE = "7c6d5e4f-3a2b-4c1d-9e8f-0a1b2c3d4e5f";
const PT_OLD = "murage_pt_OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO", PT_LIVE = "murage_pt_LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("SR16 a removal owed in a backup, for a binding already deleted, is finished after the restore", () => {
  // the relay answers 200, or 401 for a binding it no longer has (cloudflare/push-relay/src/relay.ts); the client counts both as removed
  it.each([200, 401])("the relay receives exactly one removal for the deleted binding and none for the phone's live binding (relay answers %i)", async (status) => {
    const root = mkdtempSync(join(tmpdir(), "murage-sr16-")); roots.push(root);
    const data = join(root, "source"); mkdirSync(data);
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      initializeMessageTables(db); initializeMobilePush(db);
      const store = new PushStore(db);
      store.putBinding({ bindingId: OLD, deviceId: "phone-1", publisherToken: PT_OLD, createdAt: 10 });
      // the phone pairs again before the backup: the old binding is deleted and its removal is owed in the same write
      store.putBinding({ bindingId: LIVE, deviceId: "phone-1", publisherToken: PT_LIVE, createdAt: 20 });
    } finally { db.close(); }
    const archive = join(root, "backup.zip");
    await writeInstallationArchive(data, archive);
    const result = await prepareInstallationRestore(archive, root);

    const out = new DatabaseSync(join(result.stateDirectory, "messages.db"));
    try {
      const deletes: string[] = [];
      const relay = createRelayClient("https://relay.test", (async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "DELETE") deletes.push(String(url));
        return new Response(null, { status });
      }) as typeof fetch);
      const store = new PushStore(out);
      const swept = await sweepRelayRemovals(store, relay, Date.now());
      expect(deletes).toEqual([`https://relay.test/v1/bindings/${OLD}`]);
      expect(swept).toEqual({ removed: 1, retrying: 0, abandoned: 0 });
      expect(store.binding(LIVE)?.deviceId).toBe("phone-1");
      expect(store.dueRelayRemovals(Date.now(), 10)).toEqual([]);
      expect(await sweepRelayRemovals(store, relay, Date.now())).toEqual({ removed: 0, retrying: 0, abandoned: 0 });
      expect(deletes).toHaveLength(1);
    } finally { out.close(); }
    const notes = result.modifications.map(entry => entry.action);
    expect(notes).toContain("1 phone device removal(s) you made before this backup will be finished, so those phones stay removed");
    expect(notes.some(note => note.includes("remove the device again"))).toBe(false);
  });
});
