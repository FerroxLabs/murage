// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-COMMIT per-site drivers (commit-site-harness.ts) for the Train 6 r70 takes: the H211 Forget stamp (memory/forget-stamp.ts newForgetStamp,
// through withForgetStamp, the wrapper every live Forget runs inside: memory/routes.ts and memory/settings.ts) and the P04b project copy
// (project-updates.ts backupProjects, through updateProjectsTo1026, the start's one-time project update: index.ts bootStep).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "../../../config.ts";
import { projectUpdateCopyDir } from "../../../project-update-copy.ts";
import { updateProjectsTo1026 } from "../../../project-updates.ts";
import { Store } from "../../../store.ts";
import { FORGET_STAMP_KEY, withForgetStamp } from "../../forget-stamp.ts";
import type { SiteDriver } from "../commit-site-harness.ts";

const stampRows = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS n FROM main.transcript_index_state WHERE substr(name,1,?)=?").get(FORGET_STAMP_KEY.length, FORGET_STAMP_KEY)?.n);

export const DRIVERS: Record<string, SiteDriver> = {
  "memory/forget-stamp.ts newForgetStamp#1": {
    conn: "main", realTimers: true, sharedEnd: "write-tx.ts endWrite#2", rollbackSite: "write-tx.ts abortOuter#1",
    // a Forget writes its fresh stamp in one write frame before its own work; write-tx.ts ends that transaction
    commit: async db => {
      if (await withForgetStamp(() => db, () => "forgot", () => {}) !== "forgot") throw new Error("the Forget's own work did not run");
      if (stampRows(db) !== 1) throw new Error("the Forget left no single stamp row");
    },
    // with every write refused the stamp's insert fails, the frame rolls back (write-tx.ts) and the Forget is refused before its work
  },
  "project-updates.ts backupProjects#1": {
    conn: "own", why: "the P04b copy's own DatabaseSync on backups/projects-before-1.0.26/projects.db, never messages.db",
    // a project as 1.0.25 left it: a live project channel with no projectModel, no project-updates.json entry and no 1.0.26 settings mark
    run: db => {
      const store = new Store();
      const group = store.createGroup("Fixture project", []);
      store.patchGroup(group.id, { channelProject: { goal: "fixture goal", status: "active", startedAt: 1, updatedAt: 1 } } as never);
      db.prepare("INSERT INTO project_settings(group_id,updated_at) VALUES(?,1)").run(group.id);
      updateProjectsTo1026(store, DATA_DIR, 2);
      const file = join(projectUpdateCopyDir(DATA_DIR), "projects.db");
      if (!existsSync(file)) return false;
      const copy = new DatabaseSync(file, { readOnly: true });
      // a copy whose transaction never committed holds no table at all
      try { return copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_settings'").get() !== undefined
        && copy.prepare("SELECT 1 FROM project_settings WHERE group_id=?").get(group.id) !== undefined; } finally { copy.close(); }
    },
  },
};
