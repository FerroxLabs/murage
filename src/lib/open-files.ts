// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
export interface FilesOpenDetail { botId?: string; threadId?: string; artifactId?: string; query?: string }
export function openFiles(detail: FilesOpenDetail = {}) { window.dispatchEvent(new CustomEvent("murage:open-files", { detail })); }
