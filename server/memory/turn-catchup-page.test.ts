// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, it } from "vitest";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { OPEN_PAGE_ROWS } from "./claim-index.ts";
import { claimMemoryJob, MEMORY_CLAIM_SQL } from "./jobs.ts";
import { accessFor, freshDataDir, THREAD } from "./testing/recall-fixture.ts";

afterEach(() => { closeDatabase(); });

it("turn catch-up while the claim index warms selects an eligible job in one query, excluding the prompt and live leases", () => {
  freshDataDir("active");
  const { access } = accessFor();
  const db = database();
  appendMessage(THREAD, { id: "backlog", at: 1, role: "user", kind: "text", text: "older backlog" });
  // Keep the index warming across both claims. Only the two newest jobs can participate in turn catch-up.
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,policy_revision,deletion_epoch)
    SELECT 'background-'||i,source_id,source_revision,'reflect',i,'pending',policy_revision,deletion_epoch FROM memory_jobs CROSS JOIN n
    WHERE source_id=?`).run(2 * OPEN_PAGE_ROWS + 1, `message:${THREAD}:backlog`);
  appendMessage(THREAD, { id: "older", at: 1, role: "user", kind: "text", text: "earlier fixture" });
  appendMessage(THREAD, { id: "prompt", parentId: "older", at: 2, role: "user", kind: "text", text: "current fixture" });
  const prepare = db.prepare;
  let probes = 0;
  db.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    if (sql === MEMORY_CLAIM_SQL.recentNewest) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => { probes++; return Reflect.apply(get, statement, args); };
    }
    return statement;
  };
  try {
    const options = { exclude: { threadId: THREAD, messageIds: ["prompt"] } };
    expect(claimMemoryJob("fixture", Date.now(), access.view, options)?.sourceId).toBe(`message:${THREAD}:older`);
    expect(probes).toBe(1);
    probes = 0;
    expect(claimMemoryJob("fixture", Date.now(), access.view, options)).toBeNull();
    expect(probes).toBe(1);
  } finally { db.prepare = prepare; }
});
