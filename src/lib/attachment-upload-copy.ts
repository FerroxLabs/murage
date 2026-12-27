// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { en } from "@/locales";
import { DISK_FULL_MESSAGE } from "../../shared/attachment-storage";
import { t } from "./i18n";
import { formatSize, type FileUploadErrorLine } from "./composer-attachments";

export const fileUploadErrorCopy: FileUploadErrorLine = (code, limit) =>
  t(`composer.files.${code}`, { limit: formatSize(limit) });

/** The server and the attach code say a full disk in one fixed English sentence, which also decides whether the notice
 * offers "Manage storage" (noticeOffersStorage). Another language reads the sentence it already has for a full disk. */
export function attachmentNoticeCopy(notice: string): string {
  const own = t("ux.l2b.disk.refusing");
  return own === en["ux.l2b.disk.refusing"] ? notice : notice.replaceAll(DISK_FULL_MESSAGE, own);
}
