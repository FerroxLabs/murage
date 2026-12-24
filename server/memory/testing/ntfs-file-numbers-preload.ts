// SPDX-License-Identifier: AGPL-3.0-or-later
// Test only (M14w): loaded with --import into the forked memory helper, so it sees the same NTFS-sized file numbers as the server.
import { reportNtfsFileNumbers } from "./ntfs-file-numbers.ts";

// The offset comes in the --import URL (?offset=), as the helper's environment is fixed by the controller.
const offset = new URL(import.meta.url).searchParams.get("offset");
if (process.env.MURAGE_DATA_DIR) reportNtfsFileNumbers(process.env.MURAGE_DATA_DIR, offset ? BigInt(offset) : undefined);
