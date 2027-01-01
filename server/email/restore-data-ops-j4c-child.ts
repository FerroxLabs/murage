// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// J4c test child: runs as whatever uid it is spawned with. "probe LOCK" exits 0 free / 3 busy; "hold LOCK" takes the exclusive hold, prints held (or exits 4), and waits.
import { writeFileSync } from "node:fs";
import { fixtureBusy, holdFixtureLock } from "../testing/restore-lock-fixture.ts";
const [mode, lock, marker] = process.argv.slice(2);
if (mode === "probe") process.exit(fixtureBusy(lock) ? 3 : 0);
const hold = holdFixtureLock(lock, mode === "nightly");
if (!hold) process.exit(4);
if (mode === "nightly") {
  writeFileSync(marker, "ran");
  hold.release();
  process.exit(0);
}
console.log("held");
setInterval(() => {}, 1000);
