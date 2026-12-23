// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

const url = "https://fluxrouter.ai/api/catalogue/apps-count";
const minimum = 2_000;

async function checkAppCount() {
  let count;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" });
    if (!response.ok) return `HTTP ${response.status}`;
    count = (await response.json())?.total;
  } catch {
    return "could not read the app count";
  }
  if (!Number.isSafeInteger(count) || count < 0) return "invalid app count";
  if (count < minimum) return `${count} apps; at least ${minimum} required`;
  console.log(`App catalogue claim: ${count} apps verified`);
}

const failure = await checkAppCount();
if (failure) {
  console.error(`App catalogue claim: ${failure}`);
  process.exitCode = 1;
}
