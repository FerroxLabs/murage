import { expect, it } from "vitest";
import { launchVerificationServer, runControlMurage } from "../scripts/control-murage.ts";

it("T6 isolated owner Retry HTTP route returns the terminal non-secret recovery result", async () => {
  const fixture = await launchVerificationServer(process.env);
  try {
    const doctor = await runControlMurage(["doctor", "--url", fixture.info.url]);
    expect((await fetch(`${fixture.info.url}/api/connectors/recovery/retry`, { method: "POST" })).status).toBe(404);
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const response = await fetch(`${fixture.info.url}/api/connectors/recovery/retry`, { method: "POST", headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ outcome: "failed", reason: "credential_recovery_failed", attempted: false, reconnected: false });
    console.log(JSON.stringify({ command: ["doctor", "--url", fixture.info.url], doctor, response: body, logPath: fixture.info.logPath }));
  } finally { await fixture.close(); }
}, 180_000);
