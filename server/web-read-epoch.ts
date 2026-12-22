// N1 (1.0.22 r3.1 A1): the page-reading epoch. It bumps whenever a write changes webReadEnabled(), so Off then On within
// a moment still cancels a card-free read started before it. The list below IS the set of config sections webReadEnabled()
// reads: whoever changes that helper's inputs (e.g. a top-level `webRead` section) updates this list in the same commit.
export const WEB_READ_INPUT_SECTIONS: readonly string[] = ["webSearch", "webRead"];

/** Intercepts every write of each listed section on `cfg` (Object.assign, restore, a direct assignment). Returns the epoch reader.
 *  A section a restore deletes outright loses its accessor: the reader notices on its next call, re-arms it and counts the delete as a change (fail closed: it only ever cancels). */
export function watchWebReadInputs(cfg: object, readingOn: () => boolean, sections: readonly string[] = WEB_READ_INPUT_SECTIONS): () => number {
  let epoch = 0;
  const armed = new Map<string, () => unknown>();
  const arm = (section: string, held: unknown) => {
    const get = () => held;
    Object.defineProperty(cfg, section, { enumerable: true, configurable: true, get,
      set: (value: unknown) => { const before = readingOn(); held = value; if (readingOn() !== before) epoch++; } });
    armed.set(section, get);
  };
  for (const section of sections) arm(section, (cfg as Record<string, unknown>)[section]);
  return () => {
    for (const section of sections) if (Object.getOwnPropertyDescriptor(cfg, section)?.get !== armed.get(section)) { arm(section, (cfg as Record<string, unknown>)[section]); epoch++; }
    return epoch;
  };
}
