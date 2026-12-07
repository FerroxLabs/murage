// SPDX-License-Identifier: AGPL-3.0-or-later
// Receipt producer owner: sc-safety; retained-session fixture consumer: c4-misc-a2.
// MAIN RULING INT-CONFLICT-DEFAULT: a fixture that requires S2 retention turns warm.s2r ON for the driver
// it loads (S04 replaced the scripted-CLI receipt). Real admission stays the flag plus the per-turn barrier.
import { isMainThread } from 'node:worker_threads';
import { registerHooks } from 'node:module';
if (isMainThread) registerHooks({load(url, context, next) {
  const loaded=next(url,context);
  if(!url.endsWith('/server/drivers/claude.ts'))return loaded;
  const source=typeof loaded.source==='string'?loaded.source:Buffer.from(loaded.source).toString('utf8');
  // S04: mounted reuse is the warm.s2r flag, no per-build list; these retained-session suites run with it ON.
  const anchor='import { warmS2rOn } from "./warm-s2r-flag.ts";';
  if(source.split(anchor).length!==2)throw Error('Retained-session fixture warm.s2r anchor moved');
  return {...loaded,source:source.replace(anchor,`
const warmS2rOn = () => true;
`)};
}});
