// Recoverable Markdown drafts (F4-T4, adopted U-07).
//
// Drafts live in the renderer's IndexedDB, keyed by scope + relative path.
// They are a crash-recovery copy of unsaved editor text, never a second file
// store: the `.md` on disk stays canonical and a draft is cleared when its
// text is saved or discarded.
//
// Bounds: at most 50 drafts and 10 MiB of draft text. A draft that would
// exceed either bound is refused with a visible error. Nothing is ever
// evicted to make room, because every stored draft is somebody's unsaved
// work. A browser storage quota failure is reported the same way.
//
// Quota checks and writes happen inside one IndexedDB readwrite transaction,
// so two windows cannot both squeeze past the bound, and operations from
// this renderer are applied in the order they were requested.
import type { FileRevision } from "../../shared/workspace-files";
import { documentKey, type DocumentIdentity, type DocumentMode } from "./document-session";

export const MARKDOWN_DRAFT_MAX_COUNT = 50;
export const MARKDOWN_DRAFT_MAX_BYTES = 10 * 1024 * 1024;
export const MARKDOWN_DRAFT_DB_NAME = "murage-markdown-drafts";
export const MARKDOWN_DRAFT_DB_VERSION = 1;
export const MARKDOWN_DRAFT_OBJECT_STORE = "drafts";

export interface MarkdownDraftRecord {
  /** `documentKey(identity)`. */
  key: string;
  botId: string;
  threadId: string;
  relativePath: string;
  /** Disk revision the draft text was based on. */
  baseRevision: FileRevision;
  content: string;
  draftRevision: number;
  mode?: DocumentMode;
  /** UTF-8 bytes of `content`; what the byte bound counts. */
  bytes: number;
  updatedAt: number;
  /** The editor session that preserved it. `draftRevision` counters are per
   * session, so they are only comparable between records of one writer. */
  writer?: string;
  /** Typed after this draft was found, and not yet chosen between when the document closed. */
  typing?: MarkdownDraftRecord;
}

export interface MarkdownDraftInput {
  baseRevision: FileRevision;
  content: string;
  draftRevision: number;
  mode?: DocumentMode;
  writer?: string;
  /** Both only when a found draft is stored again beside what was typed since. */
  updatedAt?: number;
  typing?: MarkdownDraftRecord;
}

/** Identifies one stored record exactly (writer, revision and write time). */
export interface StoredDraftStamp {
  writer?: string;
  draftRevision: number;
  updatedAt: number;
}

export interface ClearDraftOptions {
  /** Keep this writer's draft when it is newer than this revision (typing
   * that continued while a save was in flight). Omitted: clear whatever is
   * stored. */
  upToDraftRevision?: number;
  /** The session asking. A bounded clear never judges another writer's
   * record by this session's revision counter. */
  writer?: string;
  /** A record from an earlier session that this session found and dealt with
   * (restored, or given up by the user). A bounded clear removes it. */
  covers?: StoredDraftStamp | readonly StoredDraftStamp[] | null;
}

/** The writing session and every stored text it read (shown, or given up by the user). */
export interface KnownDrafts {
  writer: string;
  stamps: readonly StoredDraftStamp[];
}

export function draftStamp(record: MarkdownDraftRecord): StoredDraftStamp {
  return { ...(record.writer !== undefined ? { writer: record.writer } : {}), draftRevision: record.draftRevision, updatedAt: record.updatedAt };
}

function sameStamp(record: MarkdownDraftRecord, stamp: StoredDraftStamp): boolean {
  return record.writer === stamp.writer && record.draftRevision === stamp.draftRevision && record.updatedAt === stamp.updatedAt;
}

/** Every text kept under one document: the record itself and what is nested in it, each on its own. */
export function draftVersions(record: MarkdownDraftRecord): MarkdownDraftRecord[] {
  const versions: MarkdownDraftRecord[] = [];
  for (let next: MarkdownDraftRecord | undefined = record; next; next = next.typing) {
    const { typing: _typing, ...own } = next;
    versions.push({ ...own, bytes: encoder.encode(own.content).byteLength });
  }
  return versions;
}

/** The versions as one record again, the first outermost. */
export function nestDrafts(versions: readonly MarkdownDraftRecord[]): MarkdownDraftRecord | null {
  return versions.reduceRight<MarkdownDraftRecord | null>((typing, own) => (typing ? { ...own, bytes: own.bytes + typing.bytes, typing } : own), null);
}

const covered = (record: MarkdownDraftRecord, stamps: ClearDraftOptions["covers"]): boolean =>
  (Array.isArray(stamps) ? stamps as readonly StoredDraftStamp[] : stamps ? [stamps as StoredDraftStamp] : []).some(stamp => sameStamp(record, stamp));

export type MarkdownDraftErrorCode =
  | "draft-count-exceeded"
  | "draft-bytes-exceeded"
  | "storage-quota"
  | "storage-unavailable";

export interface MarkdownDraftFailure {
  ok: false;
  code: MarkdownDraftErrorCode;
  message?: string;
}

export type PreserveDraftResult = { ok: true; record: MarkdownDraftRecord } | MarkdownDraftFailure;
export type LoadDraftResult = { ok: true; record: MarkdownDraftRecord | null } | MarkdownDraftFailure;
export type ClearDraftResult = { ok: true; cleared: boolean } | MarkdownDraftFailure;
export type ListDraftsResult = { ok: true; records: MarkdownDraftRecord[]; bytes: number } | MarkdownDraftFailure;

export interface MarkdownDraftLimits {
  maxCount: number;
  maxBytes: number;
}

/** Writes a plan wants applied to the snapshot it was computed from. */
export interface DraftPlan<T> {
  put?: MarkdownDraftRecord[];
  delete?: string[];
  deletedOwners?: Set<string>;
  result: T;
}

export interface DraftBackend {
  /** Compute `plan` from a consistent snapshot of every record and apply its
   * writes atomically with that read. `write: false` must not write. */
  transact<T>(plan: (records: readonly MarkdownDraftRecord[], deletedOwners: ReadonlySet<string>) => DraftPlan<T>, options: { write: boolean }): Promise<T>;
}

const encoder = new TextEncoder();

/** Pure bound check. The same key replaces its previous draft; nothing else
 * is ever removed to make room. With `known` (what the writing window read),
 * only those records and the writer's own are replaced: a text another window
 * stored since is kept beside the new one (UI-08). */
export function planPreserveDraft(
  records: readonly MarkdownDraftRecord[],
  draft: MarkdownDraftRecord,
  limits: MarkdownDraftLimits,
  known?: KnownDrafts,
): DraftPlan<PreserveDraftResult> {
  const existing = records.find(item => item.key === draft.key);
  const mine = draftVersions(draft);
  const unseen = existing && known
    ? draftVersions(existing).filter(item => item.writer !== known.writer && !covered(item, known.stamps) && !mine.some(own => own.content === item.content))
    : [];
  const record = unseen.length ? nestDrafts([...mine, ...unseen])! : draft;
  const count = records.length + (existing ? 0 : 1);
  if (count > limits.maxCount) {
    return { result: { ok: false, code: "draft-count-exceeded" } };
  }
  const bytes = records.reduce((total, item) => total + item.bytes, 0) - (existing?.bytes ?? 0) + record.bytes;
  if (bytes > limits.maxBytes) {
    return { result: { ok: false, code: "draft-bytes-exceeded" } };
  }
  return { put: [record], result: { ok: true, record } };
}

/** Pure clear. Without `upToDraftRevision` the stored draft goes. With it
 * (bounded), the stored draft goes when it is the record `covers` names, or
 * when it is this writer's own draft at or below that revision. It is kept
 * when it is this writer's newer typing, or when it is another writer's draft
 * this session never saw (another window's unsaved work). */
export function planClearDraft(
  records: readonly MarkdownDraftRecord[],
  key: string,
  options: ClearDraftOptions = {},
): DraftPlan<ClearDraftResult> {
  const existing = records.find(item => item.key === key);
  if (!existing) return { result: { ok: true, cleared: false } };
  const upTo = options.upToDraftRevision;
  if (upTo === undefined) return { delete: [key], result: { ok: true, cleared: true } };
  const versions = draftVersions(existing);
  const kept = versions.filter(item => !covered(item, options.covers)
    && ((options.writer !== undefined && item.writer !== options.writer) || item.draftRevision > upTo));
  if (kept.length === versions.length) return { result: { ok: true, cleared: false } };
  const rest = nestDrafts(kept);
  return { ...(rest ? { put: [rest] } : { delete: [key] }), result: { ok: true, cleared: true } };
}

/** Map a thrown storage error to a visible draft failure. */
export function draftFailureFrom(error: unknown): MarkdownDraftFailure {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
  const message = error instanceof Error || (error && typeof error === "object" && "message" in error)
    ? String((error as { message: unknown }).message)
    : undefined;
  const code: MarkdownDraftErrorCode = name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED"
    ? "storage-quota"
    : "storage-unavailable";
  return { ok: false, code, ...(message ? { message } : {}) };
}

/** A draft as it is stored inside another one (`typing`). */
export function draftRecord(identity: DocumentIdentity, draft: MarkdownDraftInput, updatedAt: number): MarkdownDraftRecord {
  return {
    key: documentKey(identity),
    botId: identity.scope.botId,
    threadId: identity.scope.threadId,
    relativePath: identity.relativePath,
    baseRevision: draft.baseRevision,
    content: draft.content,
    draftRevision: draft.draftRevision,
    ...(draft.mode ? { mode: draft.mode } : {}),
    bytes: encoder.encode(draft.content).byteLength + (draft.typing?.bytes ?? 0),
    updatedAt: draft.updatedAt ?? updatedAt,
    ...(draft.writer !== undefined ? { writer: draft.writer } : {}),
    ...(draft.typing ? { typing: draft.typing } : {}),
  };
}

export interface MarkdownDraftStore {
  /** `known`: what this window may replace. Any other text under the key is kept beside the new one. */
  preserve(identity: DocumentIdentity, draft: MarkdownDraftInput, known?: KnownDrafts): Promise<PreserveDraftResult>;
  load(identity: DocumentIdentity): Promise<LoadDraftResult>;
  clear(identity: DocumentIdentity, options?: ClearDraftOptions): Promise<ClearDraftResult>;
  /** Every preserved draft, most recent first (for a recovery list). */
  list(): Promise<ListDraftsResult>;
}

export function createMarkdownDraftStore(
  backend: DraftBackend,
  options: Partial<MarkdownDraftLimits> & { now?: () => number } = {},
): MarkdownDraftStore {
  const limits: MarkdownDraftLimits = {
    maxCount: options.maxCount ?? MARKDOWN_DRAFT_MAX_COUNT,
    maxBytes: options.maxBytes ?? MARKDOWN_DRAFT_MAX_BYTES,
  };
  const now = options.now ?? Date.now;
  // Apply this renderer's operations in request order: a clear requested
  // after a preserve must not land before it.
  let queue: Promise<unknown> = Promise.resolve();
  function run<T>(operation: () => Promise<T>): Promise<T | MarkdownDraftFailure> {
    const next = queue.then(operation).catch(draftFailureFrom);
    queue = next;
    return next;
  }
  return {
    preserve(identity, draft, known) {
      const record = draftRecord(identity, draft, now());
      return run(() => backend.transact<PreserveDraftResult>((records, deleted) => {
        if (deleted.has(`bot:${record.botId}`) || deleted.has(`thread:${record.threadId}`)) {
          return { result: { ok: false, code: "storage-unavailable" } };
        }
        return planPreserveDraft(records, record, limits, known);
      }, { write: true }));
    },
    load(identity) {
      const key = documentKey(identity);
      return run(() => backend.transact(records => ({ result: { ok: true as const, record: records.find(item => item.key === key) ?? null } }), { write: false }));
    },
    clear(identity, clearOptions) {
      const key = documentKey(identity);
      return run(() => backend.transact(records => planClearDraft(records, key, clearOptions), { write: true }));
    },
    list() {
      return run(() => backend.transact(records => ({
        result: {
          ok: true as const,
          records: [...records].sort((a, b) => b.updatedAt - a.updatedAt),
          bytes: records.reduce((total, item) => total + item.bytes, 0),
        },
      }), { write: false }));
    },
  };
}

/** In-memory backend. Tests use it; it is not a fallback for real drafts,
 * because memory does not survive the crash drafts exist for. */
export function createMemoryDraftBackend(initial: MarkdownDraftRecord[] = []): DraftBackend & { records(): MarkdownDraftRecord[] } {
  let deletedOwners = new Set<string>();
  const map = new Map(initial.map(record => [record.key, { ...record }]));
  return {
    records: () => [...map.values()].map(record => ({ ...record })),
    async transact(plan, { write }) {
      const planned = plan([...map.values()].map(record => ({ ...record })), deletedOwners);
      if (!write && (planned.put?.length || planned.delete?.length || planned.deletedOwners)) throw new Error("read-only draft transaction tried to write");
      if (planned.deletedOwners) deletedOwners = planned.deletedOwners;
      for (const key of planned.delete ?? []) map.delete(key);
      for (const record of planned.put ?? []) map.set(record.key, { ...record });
      return planned.result;
    },
  };
}

class DraftStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftStorageUnavailableError";
  }
}

/** Removes every preserved document draft of a deleted bot or conversation.
 * Returns how many were removed. */
export function forgetMarkdownDrafts(
  backend: DraftBackend,
  owner: { botId: string } | { threadIds: readonly string[] },
): Promise<number> {
  return backend.transact((records, deleted) => {
    // A pane in another window may still flush a document, including a file with no draft yet.
    const deletedOwners = new Set(deleted);
    if ("botId" in owner) deletedOwners.add(`bot:${owner.botId}`);
    else for (const id of owner.threadIds) deletedOwners.add(`thread:${id}`);
    const gone = records
      .filter((record) => ("botId" in owner ? record.botId === owner.botId : owner.threadIds.includes(record.threadId)))
      .map((record) => record.key);
    return { delete: gone, deletedOwners, result: gone.length };
  }, { write: true });
}

// One non-document key keeps deletion and the write check in the same version-1 transaction.
const DELETED_OWNERS = "deleted-owners";

/** The renderer IndexedDB backend. Without IndexedDB every operation fails
 * with `storage-unavailable`; drafts are never silently kept in memory. */
export function createIndexedDbDraftBackend(
  factory: IDBFactory | undefined = globalThis.indexedDB,
  databaseName: string = MARKDOWN_DRAFT_DB_NAME,
): DraftBackend {
  let database: Promise<IDBDatabase> | null = null;
  function open(): Promise<IDBDatabase> {
    database ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (!factory) {
        reject(new DraftStorageUnavailableError("IndexedDB is not available"));
        return;
      }
      const request = factory.open(databaseName, MARKDOWN_DRAFT_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(MARKDOWN_DRAFT_OBJECT_STORE)) {
          db.createObjectStore(MARKDOWN_DRAFT_OBJECT_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another window upgrading the schema: step aside and reopen later.
        db.onversionchange = () => {
          db.close();
          database = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new DraftStorageUnavailableError("IndexedDB open failed"));
      request.onblocked = () => reject(new DraftStorageUnavailableError("IndexedDB open is blocked by another window"));
    }).catch(error => {
      database = null;
      throw error;
    });
    return database;
  }
  return {
    async transact(plan, { write }) {
      const db = await open();
      return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        let transaction: IDBTransaction;
        try {
          transaction = db.transaction(MARKDOWN_DRAFT_OBJECT_STORE, write ? "readwrite" : "readonly");
        } catch (error) {
          fail(error);
          return;
        }
        const store = transaction.objectStore(MARKDOWN_DRAFT_OBJECT_STORE);
        let result: unknown;
        const all = store.getAll();
        all.onsuccess = () => {
          try {
            const deleted = all.result.find(item => item.key === DELETED_OWNERS);
            const planned = plan(all.result.filter(item => item.key !== DELETED_OWNERS), deleted?.owners ?? new Set());
            result = planned.result;
            if (!write && (planned.put?.length || planned.delete?.length || planned.deletedOwners)) throw new Error("read-only draft transaction tried to write");
            if (planned.deletedOwners) store.put({ key: DELETED_OWNERS, bytes: 0, owners: planned.deletedOwners });
            for (const key of planned.delete ?? []) store.delete(key);
            for (const record of planned.put ?? []) store.put(record);
          } catch (error) {
            fail(error);
            try { transaction.abort(); } catch { /* already finished */ }
          }
        };
        transaction.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(result as never);
        };
        transaction.onerror = () => fail(transaction.error ?? all.error ?? new DraftStorageUnavailableError("IndexedDB transaction failed"));
        transaction.onabort = () => fail(transaction.error ?? new DraftStorageUnavailableError("IndexedDB transaction aborted"));
      });
    },
  };
}
