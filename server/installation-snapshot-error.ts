// SPDX-License-Identifier: AGPL-3.0-or-later
export class InstallationSnapshotError extends Error {
  readonly code: string;
  /** The item in the data folder the refusal is about, relative to it and
   * with "/" separators, so the person is told which file to look at. */
  readonly path?: string;
  /** GitHub #50: the database object a schema refusal is about (its type and name, never its definition or any row), so the
   *  person and support can see what was refused. A name that is not a plain identifier is never repeated. */
  readonly object?: { type: string; name: string };
  constructor(code: string, options?: { cause?: unknown; path?: string; object?: { type: string; name: string } }) {
    const object = options?.object && { type: schemaWord(options.object.type), name: schemaWord(options.object.name) };
    super(`Murage database snapshot refused (${code}${object ? `: ${object.type} ${object.name}` : ""}). Original installation data was preserved.`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "InstallationSnapshotError";
    this.code = code;
    if (options?.path) this.path = options.path.split("\\").join("/");
    if (object) this.object = object;
  }
}


/** An SQLite object name or type as written in sqlite_schema, or a fixed placeholder when it is not a plain identifier. */
function schemaWord(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(value) ? value : "(unnamed)";
}
