/** suitefix-a (continuation-lent S3 W8): a stored line keeps the `<attached-image path>` / `<attached-file path>` tags the composer
 * wrote, and a memory record cut from it carries them. Record text that reaches a model (the remembered-context frame, the
 * first-turn brief, memory_get, memory_search) reads each tag as a plain marker, never its stored
 * attachments/ path: lent pictures reach the engine apart (continuation pack), and a path from another conversation is not the
 * reader's to open. Same marker as thread-recall.ts readRow. A tag a working-notes checkpoint cut short (no closing `>`) is masked to the
 * end of its line, so no path prefix rides either. */
export const PICTURE_NOT_SHOWN = "[picture not shown]";
export const FILE_NOT_SHOWN = "[file not shown]";
export const maskStoredAttachmentTags = (text: string): string =>
  text.replace(/<attached-image\b[^>\n]*>?/g, PICTURE_NOT_SHOWN).replace(/<attached-file\b[^>\n]*>?/g, FILE_NOT_SHOWN);
