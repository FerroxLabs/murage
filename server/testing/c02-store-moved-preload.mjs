// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Imported explicitly by server/c02-store-moved-api.test.ts after fake-engine-server-preload.mjs; never loaded by the application.
// C02 store moved (MAIN-RULING :20903): the owner saves a folder choice in the window between a turn's setup and its engine
// start. The booted server is unchanged; this loader hook only (1) keeps each FolderTrustStore the server makes, and (2) runs
// the owner's save on the server's live store ONCE, as the turn makes its private Fuigo home (after the turn read its source
// revision, before the engine starts). The save is the same store call the folder-trust card answer makes.
// C02_CUT_FILE names a file the test writes before a turn: {"store": <the server's folder-trust.json>, "folder": <folder>,
// "decision": "trust" | "reject"}. The cut consumes it (renames it to <file>.done), so each instruction fires once.
// C02 post-spawn (MAIN-RULING :20986): C02_POST_SPAWN_FILE, the same instruction, lands later: after the engine started and the turn
// was handed back, just before the first prompt write's submission fence (server/drivers/acp/core.ts), when no prompt byte has gone.
// C02_AFTER_PROMPT_FILE lands as the driver answers the engine's folder question; with an engine that asks only once the prompt arrived
// (FAKE_ACP_TRUST_ON_PROMPT) that is after the prompt is out.
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join } from 'node:path';

// The server names its data folder by the disk's own spelling (electron/data-dir-lease.mjs); the test may hold another one.
const onDisk = file => join(realpathSync.native(dirname(file)), basename(file));
const STORES = Symbol.for('murage.test.c02.folderTrustStores');
globalThis[STORES] = [];
globalThis[Symbol.for('murage.test.c02.cut')] = (name = 'C02_CUT_FILE') => {
  const file = process.env[name];
  if (!file || !existsSync(file)) return;
  // an array is a queue: one instruction per cut, the file is consumed with the last one
  const read = JSON.parse(readFileSync(file, 'utf8')), queue = Array.isArray(read) ? read : [read];
  const { store, folder, decision, skip } = queue.shift();
  if (queue.length) writeFileSync(file, JSON.stringify(queue)); else renameSync(file, `${file}.done`);
  if (skip) return; // {"skip": true}: this cut passes; the next instruction waits for the next cut (e.g. the retry's own setup)
  const live = globalThis[STORES].filter(entry => onDisk(entry.file) === onDisk(store));
  if (live.length !== 1) throw new Error(`c02 preload: expected the one live folder-trust store, found ${live.length}`);
  live[0].remember(folder, decision, 'card', { key: folder, consent: 2 });
};

const rewrite = (source, from, to) => {
  if (source.split(from).length !== 2) throw new Error(`c02 preload: anchor not found once: ${from}`);
  return source.replace(from, to);
};
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url.endsWith('/server/folder-trust.ts')) {
      return { ...loaded, source: rewrite(String(loaded.source), '  constructor(file: string) {\n    this.file = file;\n',
        "  constructor(file: string) {\n    this.file = file;\n    globalThis[Symbol.for('murage.test.c02.folderTrustStores')]?.push(this);\n") };
    }
    if (url.endsWith('/server/folder-trust-seed.ts')) {
      return { ...loaded, source: rewrite(String(loaded.source), 'export function isolatedFuigoConfigurationHome(turn: { sourceHome: string | null }, root: string = DATA_DIR): { home: string; release(): void; login: string | null } {\n',
        'export function isolatedFuigoConfigurationHome(turn: { sourceHome: string | null }, root: string = DATA_DIR): { home: string; release(): void; login: string | null } {\n'
        + "  globalThis[Symbol.for('murage.test.c02.cut')]?.();\n") };
    }
    if (url.endsWith('/server/drivers/acp/core.ts')) {
      const anchor = '            // The submission fence (SendTurnInput.beforeSubmit), for every\n';
      const asked = '        const answerFolderTrustV2 = (id: unknown, params: any, sources: string[], deskLive: "bare" | "linked" | null, haltedWhileAsked = false) => {\n';
      const source = rewrite(String(loaded.source), anchor, "            globalThis[Symbol.for('murage.test.c02.cut')]?.('C02_POST_SPAWN_FILE');\n" + anchor);
      return { ...loaded, source: rewrite(source, asked, asked + "          globalThis[Symbol.for('murage.test.c02.cut')]?.('C02_AFTER_PROMPT_FILE');\n") };
    }
    return loaded;
  },
});
