// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// node scripts/build-shipped-models.mjs <router checkout>/config/litellm-config.yaml
// Only public pin IDs cross the repository boundary. Never copy routing details.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";
import { isRetiredFluxModel } from "../shared/flux-models.ts";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";

const { model_list } = parse(readFileSync(process.argv[2], "utf8"));
const pins = [...new Set(model_list.map(row => row.model_name).filter(id => id.startsWith("flux-pinned-") && !isRetiredFluxModel(id)))].sort();
if (!pins.length || pins.some(id => !/^flux-pinned-[a-z0-9][a-z0-9.-]*$/.test(id))) throw new Error("Invalid router pin list");
const drivers = Object.fromEntries(BUILT_IN_DRIVERS.map(driver => [
  driver.driverKind, Object.fromEntries(driver.models.options.map(({ id, label }) => [id, label])),
]));
writeFileSync(new URL("../shared/shipped-models.json", import.meta.url), JSON.stringify({ pins, drivers }, null, 2) + "\n");
