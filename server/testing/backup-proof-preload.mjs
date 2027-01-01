// Loaded into the proof's own Murage servers on macOS and Linux. The app keeps
// its web document ledger in /tmp on purpose, whatever TMPDIR says
// (web-document-budget.ts). Only that one folder is moved under the proof folder.
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const { join } = path;
path.join = (first, ...rest) => join(first === "/tmp" && rest[0]?.startsWith("murage-web-budget-") ? tmpdir() : first, ...rest);
syncBuiltinESMExports();
