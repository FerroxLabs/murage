// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25: there is no search index (search-removal.ts); a search reads messages.db directly, so a raw SQL fixture has nothing to wait
// for. The helpers stay so the search behaviour tests read the same.
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { database } from "../database.ts";

export async function liftSearchPace<T>(run: () => Promise<T>): Promise<T> { return run(); }
export async function rebuildSearchFixture(_db = database()): Promise<void> {}
export async function waitSearchFixture(_db = database()): Promise<void> {}

export interface SearchStatement { sql: string; rows: number; calls: number }
/** Observe the statements a search runs on the serving handle (and any other handle it opens). */
export function watchSearch<T>(run: () => T): { out: T; statements: SearchStatement[] } {
  const db = database(), statements: SearchStatement[] = [];
  const wrap = (statement: ReturnType<DatabaseSync["prepare"]>, sql: string) => {
    const entry = { sql, rows: 0, calls: 0 }; statements.push(entry);
    return new Proxy(statement, { get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args);
        if (key === "all" || key === "get") entry.calls++;
        if (key === "all") entry.rows += out.length; else if (key === "get") entry.rows += out ? 1 : 0;
        return out;
      };
    } });
  };
  const ownPrepare = db.prepare.bind(db), prototypePrepare = DatabaseSync.prototype.prepare;
  const own = vi.spyOn(db, "prepare").mockImplementation(sql => wrap(ownPrepare(sql), sql));
  const reader = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const statement = prototypePrepare.call(this, sql);
    return this !== db ? wrap(statement, sql) : statement;
  });
  try { return { out: run(), statements }; } finally { reader.mockRestore(); own.mockRestore(); }
}

/** Writes made while no index could see them: with no index, a search sees every row at once. */
export async function pendingSearchFixture(_db = database()): Promise<void> {}
