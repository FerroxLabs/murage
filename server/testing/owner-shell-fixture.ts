// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Use the fixture login shell for initial account proof and subsequent refreshes. */
export const fixtureOwnerShellSource = String.raw`
  if (process.platform !== "win32") {
    const { writeFileSync } = await import("node:fs");
    const os = (await import("node:os")).default;
    const account = os.userInfo;
    const shell = process.env.MURAGE_DATA_DIR + "/fixture-owner-shell";
    writeFileSync(shell, '#!/bin/sh\nexport PATH=/usr/bin:/bin\nexec /bin/sh -c "$4"\n', { mode: 0o700 });
    os.userInfo = (...args) => ({ ...account(...args), shell });
    (await import("node:module")).syncBuiltinESMExports();
    const { pathToFileURL } = await import("node:url");
    const { captureOwnerEnv } = await import(pathToFileURL(process.cwd() + "/server/env-path.ts").href);
    if ((await captureOwnerEnv()).capture !== "session") throw new Error("The fixture login shell could not be read");
  }
`;
