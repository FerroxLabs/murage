// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { safeWipeSync } from "../testing/safe-wipe.mjs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
import { historicalSend } from "./testing/account-sends.ts";
import { snapshotInstallationDatabase } from "../installation-database-snapshot.ts";

it("R1 the backup withdraws an uncommitted mailbox send even when dispatched_at was stamped", async () => {
  const app = await launchVerificationServer(process.env);
  const dir = mkdtempSync(join(tmpdir(), "mail-recovery-"));
  try {
    await app.stop();
    const file = join(app.info.dataDir, "messages.db");
    const archive = join(dir, "snapshot.db");
    let sendId: string;
    {
      using db = new DatabaseSync(file);
      sendId = historicalSend(db, "mbx_" + randomUUID(), "delivery", "dispatching");
    }
    await snapshotInstallationDatabase(app.info.dataDir, archive);
    using db = new DatabaseSync(archive, { readOnly: true });
    expect(db.prepare("SELECT state, due_at FROM email_sends WHERE send_id=?").get(sendId)).toEqual({ state: "withdrawn", due_at: null });
    using live = new DatabaseSync(file, { readOnly: true });
    expect(live.prepare("SELECT state FROM email_sends WHERE send_id=?").get(sendId)?.state).toBe("dispatching");
  } finally { await app.close(); safeWipeSync(dir); }
}, 90000);
