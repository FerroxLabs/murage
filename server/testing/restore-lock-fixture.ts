// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { cloudDataOpsBusy, holdCloudDataOpsLock, type DataOpsHold } from "../cloud-data-ops-lock.ts";

// The Cloud image uses util-linux flock. Elsewhere SQLite takes a kernel lock on the same scratch file.
export function holdFixtureLock(path: string, wait = false): DataOpsHold | null {
  if (process.platform === "linux") return holdCloudDataOpsLock(path);
  const db = new DatabaseSync(path, { timeout: wait ? 5000 : 0 });
  try { db.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return null;
    throw error;
  }
  return { release() { if (db.isOpen) db.close(); } };
}

export function fixtureBusy(path: string): boolean {
  if (process.platform === "linux") return cloudDataOpsBusy(path);
  const probe = holdFixtureLock(path);
  probe?.release();
  return !probe;
}
