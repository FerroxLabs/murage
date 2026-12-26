// SPDX-License-Identifier: AGPL-3.0-or-later
export class InstallationSnapshotError extends Error {
  readonly code: string;
  /** The item in the data folder the refusal is about, relative to it and
   * with "/" separators, so the person is told which file to look at. */
  readonly path?: string;
  /** GitHub #50: the database object a schema refusal is about (its type and name, never its definition or any row), so the
   *  person and support can see what was refused. A name that is not a plain identifier is never repeated. */
  readonly object?: { type: string; name: string };
  /** What the person can do about this refusal, in plain words; also the last sentence of the message. */
  readonly advice?: string;
  constructor(code: string, options?: { cause?: unknown; path?: string; object?: { type: string; name: string }; advice?: string }) {
    const object = options?.object && { type: schemaWord(options.object.type), name: schemaWord(options.object.name) };
    super(`Murage database snapshot refused (${code}${object ? `: ${object.type} ${object.name}` : ""}). Original installation data was preserved.${options?.advice ? ` ${options.advice}` : ""}`, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "InstallationSnapshotError";
    this.code = code;
    if (options?.path) this.path = options.path.split("\\").join("/");
    if (object) this.object = object;
    if (options?.advice) this.advice = options.advice;
  }
}


/** An SQLite object name or type as written in sqlite_schema, or a fixed placeholder when it is not a plain identifier. */
export function schemaWord(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/.test(value) ? value : "(unnamed)";
}

/** A database object's name as SQLite compares names: the letters A to Z without regard to capitals, every other character (a space, an
 * accent) as it is. toLowerCase alone would also fold letters SQLite keeps apart. */
export function sqliteName(name: string): string {
  return name.replace(/[A-Z]+/g, letters => letters.toLowerCase());
}
