import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCuaDisplay, stageLinuxCua, stageLinuxX11 } from "./cua-linux-release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const offline = process.argv.includes("--offline") || process.env.MURAGE_CUA_OFFLINE === "1";
await stageLinuxX11(root, offline);
const result = await stageLinuxCua({
  rootDirectory: root, offline,
  archivePath: process.env.MURAGE_CUA_ARCHIVE_PATH,
});

await buildCuaDisplay(root);
console.log(`Staged CUA Driver ${result.manifest.version} from ${result.source} at ${result.stageDirectory}`);
