// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The reader corpus of server/reader-hang-105.test.ts (moved here unchanged so the M310 verdict identity test reads the same
// strings): ~5k generated command strings from a fixed seed. Fixture strings are inert data, never executed.

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROGRAMS = [
  "cmd.exe /c", "cmd /c", "cmd /k", "cmd /r", "powershell -Command", "pwsh -NoProfile -c", "bash -c", "sh -lc", "zsh -ic",
  "rd /s /q", "rmdir /s /q", "del /f /q", "erase", "rm -rf", "rm -r", "Remove-Item -Recurse -Force", "ri -r -fo", "dir", "echo", "type",
  "copy", "xcopy /e", "robocopy /mir", "git clean -fdx", "find . -delete", "python -c", "node -e", "source", ".", "bash", "python",
  "Get-ChildItem | Remove-Item", "cd", "pushd", "set X=", "$x =", "for /f %i in ('dir /b') do", "if exist", "start", "call",
  "curl -X DELETE", "gh api -X DELETE", "mv", "rsync --delete", "sudo rm -rf", "xargs rm", "find / -exec rm {} +",
];
const TARGETS = [
  "C:\\Windows", "C:\\", "C:\\Users\\Public", "D:\\data\\x", "\\\\server\\share\\x", "C:notes.txt", "\\temp\\x", "%USERPROFILE%\\Desktop",
  "%TEMP%\\x", "$env:USERPROFILE\\x", "~", "~/proj", "/", "/tmp/a", "/var/b", "/etc", "/s", "/q", "./build", "../up", "*", "C:\\*",
  "\"C:\\Program Files\\x\"", "'C:\\a b'", "\"$HOME\"", "${HOME}/x", "$(pwd)/x", "`pwd`/y", "\"a\\\"b\"", "'it''s'", "x\\ y",
  "venv/bin/activate", "~/.zshrc", "./env.sh", "build.sh", "manage.py", "/dev/sda", "\\\\.\\PhysicalDrive0", "-rf", "--", "/d",
];
const JOINERS = [" & ", " && ", " || ", " | ", "; ", "\n", " ", " ^& ", "\r\n", " 2>&1 ", " > out.txt ", " < in.txt "];
const NOISE = ["\\", "\\\\", "\"", "'", "`", "^", "%", "!", "$", "(", ")", "{", "}", "[", "]", "#", "<<EOF\n", "@'\n", "\n'@", "*", "?", ":", "/"];

function nestQuotes(random: () => number, text: string): string {
  const depth = Math.floor(random() * 4);
  let out = text;
  for (let i = 0; i < depth; i++) {
    out = random() < 0.5 ? `"${out.replace(/"/g, random() < 0.5 ? '\\"' : '""')}"` : `'${out.replace(/'/g, "'\\''")}'`;
    if (random() < 0.5) out = `${PROGRAMS[Math.floor(random() * 9)]} ${out}`;
  }
  return out;
}

export function generated(count: number): string[] {
  const random = rng(105);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    const parts: string[] = [];
    const commands = 1 + Math.floor(random() * 5);
    for (let c = 0; c < commands; c++) {
      let command = `${pick(PROGRAMS)} ${pick(TARGETS)}`;
      for (let t = Math.floor(random() * 4); t > 0; t--) command += ` ${pick(TARGETS)}`;
      if (random() < 0.3) command += pick(NOISE);
      if (random() < 0.3) command = nestQuotes(random, command);
      parts.push(command);
      parts.push(pick(JOINERS));
    }
    let text = parts.join("");
    // long inputs: repeated targets, deep backslash runs, long words
    const roll = random();
    if (roll < 0.04) text = `rd /s /q ${Array.from({ length: 400 }, (_, i) => `C:\\d${i}\\x`).join(" ")}`;
    else if (roll < 0.08) text = `rm -rf ${Array.from({ length: 400 }, (_, i) => `/top${i}/x`).join(" ")}`;
    else if (roll < 0.1) text = `${pick(PROGRAMS)} ${"\\".repeat(2000 + Math.floor(random() * 4000))}`;
    else if (roll < 0.12) text = `${pick(PROGRAMS)} ${"\"".repeat(1 + Math.floor(random() * 3000))}`;
    else if (roll < 0.14) text = `${pick(PROGRAMS)} ${"a".repeat(20_000)} & rd /s /q C:\\Windows`;
    else if (roll < 0.16) text = Array.from({ length: 300 }, () => `${pick(PROGRAMS)} ${pick(TARGETS)}`).join(pick(JOINERS));
    out.push(text);
  }
  return out;
}
