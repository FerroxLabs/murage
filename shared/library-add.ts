// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
export interface LibraryFacts {
  name: string;
  bots: Array<{ name: string; role?: string }>;
  skills: string[];
  playbooks: string[];
  rooms: string[];
  routines: string[];
  apps: string[];
}
export interface LibraryAddCard {
  id: string;
  slug: string;
  revision: string;
  guardDigest: string;
  facts: LibraryFacts;
}
