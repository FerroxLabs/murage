export interface BackupSkipped { count: number; ownerCount?: number; items: Array<{ path: string; reason: string }>; bots?: Record<string, string> }
export const RECOVERED_ROWS: "recovered-rows";
export const RECOVERED_ROWS_NOTICE: string;
export function backupSkippedLines(skipped: unknown, roster?: readonly { name: string; threadId: string; tasks?: readonly { threadId: string; title: string }[] }[]): string[];
/** The list was really read: whole in shape, also when it says that nothing was left out. */
export function backupListRead(skipped: unknown): boolean;
export interface BackupLeftOut { count: number; listed: number; unlisted: number; unreadable: number; messages: number; chats: number; other: number; notifications: string[]; otherReasons: string[]; rebuildable: number; rebuildableBots: string[]; calm: boolean }
export function incompleteBackup(skipped: unknown): string | null;
export function backupLeftOut(skipped: unknown): BackupLeftOut | null;
