// What a run of the proof says. Three counts that are never added together,
// and one line for an owner.
const same = (a, [row, fault, step]) => a.row === row && a.fault === fault && a.step === step;

/** One entry per planned row. A row without a result was not reached, whatever the reason. */
export function settle(cases, rows) {
  return cases.map(planned => {
    const ended = rows.filter(row => same(row, planned) && row.outcome !== "planned").at(-1);
    const [row, fault, step] = planned;
    return ended ?? { row, fault, step, outcome: "not reached", red: true, reason: "no result" };
  });
}

export function counts(cases, rows) {
  const settled = settle(cases, rows), of = outcome => settled.filter(row => row.outcome === outcome).length;
  return { restored: of("restored"), partly: of("restored without a file"), refused: of("refused"), notReached: of("not reached"), failed: of("failed"),
    red: settled.filter(row => row.red).length, gaps: [...new Set(settled.flatMap(row => row.gaps ?? []))].sort(), settled };
}

export function ownerLine(cases, rows, { outside = [], failure, stopped } = {}) {
  const { restored, partly, refused, notReached, failed, red, gaps } = counts(cases, rows);
  const proven = restored > 0 && red === 0 && notReached === 0 && !gaps.length && !outside.length && !failure && !stopped;
  const parts = [`${restored} restored and compared`, `${refused} refused, original whole`, `${notReached} not reached`];
  if (partly) parts.push(`${partly} restored without a file that was in use, as the backup says`);
  const why = [notReached && !failure && !stopped && "the run ended before every row was done, the table says why",
    failed && `${failed} rows went wrong, the table says why`,
    red > notReached + failed && `${red - notReached - failed} refused that should have been restored`, gaps.length && `every restore misses something known (${gaps.join(", ")})`,
    outside.length && `${outside.length} ${outside.length === 1 ? "file" : "files"} changed outside the test folder`, stopped, failure?.split("\n")[0].replace(/\.$/, "")].filter(Boolean);
  return { proven, line: `${proven ? "Backups work" : "Backups are NOT proven"}: ${parts.join(", ")}.${why.length ? ` Reason: ${why.join("; ")}.` : ""}` };
}

export function tableOf(cases, rows, { outside = [], failure, stopped, said = "" } = {}) {
  const { settled } = counts(cases, rows);
  const lines = settled.map(row => [row.red ? "RED" : "ok", row.outcome, row.row, row.fault, row.step, `${row.seconds ?? "-"} s`, row.failure ?? "-",
    [...(row.gaps ?? []), row.note, ...(row.moves ?? []), row.reason?.replaceAll("\n", " / ")].filter(Boolean).join("; ")].join("\t"));
  return ["result\toutcome\trow\tfault\tstep\ttime\tanswer of the app\tdetails", ...lines, "", "Changed outside the test folder: " + (outside.length || "nothing"), ...outside,
    ...[failure, stopped].filter(Boolean), "", said.slice(-20000)].join("\n") + "\n";
}
