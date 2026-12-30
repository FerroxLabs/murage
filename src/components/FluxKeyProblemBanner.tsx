// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE FLUX KEY DOES NOT WORK: SAY SO, AND OFFER THE FIX.
//
// The server reports the saved Flux slot as `keyState` (server/flux-config.ts):
// `not-flux` when what is saved is not a Flux Router key at all (a web
// address, a short value, another provider's key), and `refused` when Flux
// Router answered 401 or 403 to it. Without this line the owner would only
// see Flux models go quiet. (A refused key is still sent on turns, so the copy
// says Flux refused it, never that Murage stopped using it.)
import { FluxMark } from "./ProviderIcons";
import { Band, splitBand } from "./ui/Band";
import { Button } from "./ui/Button";

import { t } from "@/lib/i18n";
import { isCloudHome } from "@/lib/cloud-workspace";
import { useStore, type ConfigStatus } from "@/state/store";

export function fluxKeyProblemNotice(flux: ConfigStatus["flux"] | undefined): string | null {
  if (flux?.keyState === "refused") return t("fluxKeyBanner.refused");
  if (flux?.keyState === "not-flux") return t("fluxKeyBanner.notFlux");
  return null;
}

export function FluxKeyProblemBanner() {
  const { state, dispatch } = useStore();
  const text = fluxKeyProblemNotice(state.config?.flux);
  // A Cloud home's key is delivered for the customer: they never hold one, so "paste a current key" has nothing to ask of them.
  // Credits trouble reaches them in plain words through the home's own Fuigo pause notice (server/cloud-home/copy.ts fluxPaused*).
  if (!text || isCloudHome()) return null;
  const other = state.instances.some(engine => engine.enabled !== false && engine.driverKind !== "fuigoAgent" &&
    engine.snapshot.state === "available" && engine.snapshot.authenticated === true);
  const title = state.config?.flux?.keyState === "not-flux" ? t("ux.face-g6c.band.flux.invalid") : splitBand(text).title;
  return <Band priority="flux" tone="warn" icon={FluxMark} title={title}
    text={other && t("ux.face-g6c.band.flux.works")}
    action={<Button title={text} onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "models" })}>{t("fluxKeyBanner.fix")}</Button>} />;
}
