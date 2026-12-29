import dark from "@/assets/brand/flux-wordmark-dark.png";
import light from "@/assets/brand/flux-wordmark-light.png";
import { useActiveSkin } from "@/lib/use-active-skin";

export default function FluxWordmark({ height = 22 }: { height?: number }) {
  return <img src={useActiveSkin() === "light" ? light : dark} alt="Flux Router"
    width={Math.round(height * 720 / 106)} height={height} style={{ height }} className="inline-block object-contain align-middle" />;
}
