// SPDX-License-Identifier: AGPL-3.0-or-later
// Permission inputs only. The verification engine never runs these commands.
export const redirectStages = ([
  ['stderr only', '2> errors.txt'],
  ['append and duplicate', '4>> log.txt 2>&4'],
  ['close and read', '2>&- 3< input.txt'],
  ['chained stages', '2>> errors.txt | cat - | 5>&1'],
  ['cat side input', 'cat 3<<< "echo safe"'],
  ['cat unbuffered', 'cat -u 2>> errors.txt'],
  ['tee stderr', 'tee copy.txt 2> errors.txt'],
  ['wrapped tee', 'command tee -a copy.txt 4> log.txt 2>&4'],
] as const).map(([name, stage]) => [name, `echo 'rm -rf /' | ${stage} | sh`] as const);
