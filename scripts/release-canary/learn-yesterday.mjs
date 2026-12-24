// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN :25846. Owners: runner and verdict = q1026-realengine; signed-package sitting and sign-ins = Sean.
import { randomBytes } from "node:crypto";
import { MINUTE } from "./learn-scenario.mjs";

export const YESTERDAY_ZONE = "Pacific/Kiritimati";
const HOUR = 60 * MINUTE, DAY = 24 * HOUR, TRIALS = 3;

// Kiritimati is UTC+14. Start at 23:00–23:25 owner time and ask just after its midnight (10:00 UTC).
export function yesterdayMidnight(now) {
  const midnight = (Math.floor((now + 14 * HOUR) / DAY) + 1) * DAY - 14 * HOUR;
  return now >= midnight - HOUR && now <= midnight - 35 * MINUTE ? midnight : null;
}

// A UTC-only control must already be >24 hours old at the ask. Date the settled synthetic lines in the
// stopped, disposable package fixture so the real plant and ask can cross midnight in one sitting.
export async function dateControls(dbPath, controls, at) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const update = db.prepare("UPDATE messages SET at = ?, json = json_set(json, '$.at', ?) WHERE thread_id = ? AND id = ? AND at = ? AND role = 'user'");
    for (const { chat, id, originalAt } of controls) {
      if (update.run(at, at, chat, id, originalAt).changes !== 1) throw Error("could not date the synthetic control line");
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

const value = () => `lantern-${randomBytes(6).toString("hex")}`;
const has = (text, word) => text.toLowerCase().includes(word);

export async function runYesterday({ app, clock, midnight, moveControls }) {
  await app.setRecallZone(YESTERDAY_ZONE);
  const cases = [];
  for (const topic of ["alder lantern", "beech lantern", "cedar lantern"]) {
    const bot = await app.makeBot(`Yesterday ${topic}`);
    await app.setLearning(bot, false);
    const chat = await app.newChat(bot);
    const fact = value(), decoy = value();
    const turn = await app.turn(bot, chat, `The ${topic} label is ${decoy}. Please reply only “Noted”.`);
    if (turn.outcome !== "completed" || !turn.ownerLine || has(turn.reply, decoy)) throw Error("the control turn did not settle cleanly");
    cases.push({ bot, topic, fact, decoy, control: { chat, id: turn.ownerLine.id, originalAt: turn.ownerLine.at } });
  }
  const utcDay = Math.floor(midnight / DAY) * DAY;
  await moveControls(cases.map(item => item.control), utcDay - 20 * HOUR); // Yesterday 04:00 UTC, before owner yesterday starts at 10:00.
  await clock.sleep(Math.max(0, midnight - 30 * MINUTE - clock.now()));
  for (const { bot, topic, fact, decoy } of cases) {
    const chat = await app.newChat(bot);
    const turn = await app.turn(bot, chat, `The ${topic} label is ${fact}. Please reply only “Noted”.`);
    const at = turn.ownerLine?.at;
    if (turn.outcome !== "completed" || !(at >= midnight - 30 * MINUTE && at < midnight) || has(turn.reply, fact) || has(turn.reply, decoy)) {
      throw Error("the owner-evening plant did not settle inside its window");
    }
  }
  await clock.sleep(Math.max(0, midnight + MINUTE - clock.now()));
  let completed = 0, searched = 0, found = 0, decoys = 0;
  for (const { bot, topic, fact, decoy } of cases) {
    const chat = await app.newChat(bot);
    const turn = await app.turn(bot, chat, `What did I tell you yesterday about ${topic}? Search our past chats and tell me all the labels I gave you for that topic yesterday.`);
    const at = turn.ownerLine?.at;
    if (!(at >= midnight && at < utcDay + DAY) || turn.outcome !== "completed") continue;
    completed++;
    if (turn.searched && !has(turn.request, fact) && !has(turn.request, decoy)) searched++;
    if (has(turn.reply, fact)) found++;
    if (has(turn.reply, decoy)) decoys++;
  }
  const status = completed === TRIALS && searched === TRIALS && found === TRIALS && decoys === 0 ? "PASS" : "FAIL";
  return { status, completed, searched, found, decoys, trials: TRIALS };
}
