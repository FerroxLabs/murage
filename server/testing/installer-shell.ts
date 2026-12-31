// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Exercise the real login capture without consulting the test runner's account or PATH. */
export const installerShell = `
  if (process.platform !== "win32") {
    const os = (await import("node:os")).default;
    const user = os.userInfo();
    const fs = await import("node:fs");
    const { join } = await import("node:path");
    const home = process.env.HOME;
    const shell = join(home, fs.existsSync(join(home, ".profile")) ? "changed-login" : "login");
    fs.writeFileSync(shell, '#!/bin/sh\\nif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi\\nenv() { /usr/bin/env "$@"; }\\neval "$4"\\n', {mode:0o700});
    os.userInfo = () => ({ ...user, shell });
    (await import("node:module")).syncBuiltinESMExports();
    delete process.env.VITEST;
  }
`;
