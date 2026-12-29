import { classifyLocalHostname } from "../../shared/local-models";

// A loopback link opened on another device would point back to that device.
function phoneHost(host: string): boolean {
  if (!host || /[\s/\\?#@]/.test(host)) return false;
  try {
    const name = new URL(directHTTPOrigin(host, 80)).hostname.replace(/^\[|\]$/g, "");
    return classifyLocalHostname(name) !== "loopback";
  } catch { return false; }
}

interface CompanionPairingLinkOptions {
  address: string;
  port: number;
  code: string;
  token: string;
  name?: string;
  /** Every host the phone could dial later, best first. Carried alongside
   * `address` so the app can fall back when the paired host stops resolving
   * — a tailnet name is unreachable the moment the phone leaves the tailnet,
   * while the LAN address keeps working. Older mobile builds ignore it. */
  hosts?: string[];
  /** Complete base URLs for current mobile builds. Encoded separately from
   * the legacy address/hosts fields so HTTPS and port 443 stay unambiguous. */
  endpoints?: CompanionEndpoint[];
}

export type CompanionEndpointKind = "hosted" | "tailnet" | "lan" | "bonjour";

export interface CompanionEndpoint {
  url: string;
  kind: CompanionEndpointKind;
  priority: number;
}

export type CompanionPairingRouteMode = "automatic" | "local" | "tailscale";

export interface CompanionPairingRouteSource {
  port: number;
  addresses?: string[];
  tailscale?: string;
  tailnetName?: string;
  lan?: string | null;
  hosts?: string[];
  endpoints?: CompanionEndpoint[];
  discovery?: { advertising: boolean; name: string };
}

export interface CompanionPairingRoute {
  address: string;
  port: number;
  hosts?: string[];
  endpoints?: CompanionEndpoint[];
}

/** The address a person reads off the screen when they cannot scan: a hosted
 * route is an https address with no port to type (the phone puts the https
 * in front and 443 is implied), every other route is `host:port` because it
 * is a direct connection on the local network or the tailnet. A hosted route
 * whose endpoint cannot be parsed falls back to `host:port`. */
export function companionPairingAddressText(
  route: Pick<CompanionPairingRoute, "address" | "port" | "endpoints"> | null | undefined,
): string | null {
  if (!route) return null;
  const first = route.endpoints?.[0];
  if (first?.kind === "hosted") {
    try {
      const parsed = new URL(first.url);
      if (parsed.protocol === "https:") return parsed.origin;
    } catch {
      // fall through to host:port
    }
  }
  return `${route.address}:${route.port}`;
}

/** True when the route's first choice is Murage's hosted https route, so the
 * typed code is the only thing a person needs. */
export function companionPairingRouteIsHosted(
  route: Pick<CompanionPairingRoute, "endpoints"> | null | undefined,
): boolean {
  return route?.endpoints?.[0]?.kind === "hosted";
}

export interface CompanionPairingRoutePin {
  route: CompanionPairingRoute;
  /** The exact protected transport selected when the QR was created. A
   * local-only route has no protected transport to retain. */
  protectedEndpoint: CompanionEndpoint | null;
}

/** How many fallback hosts a link will carry. The list is tiny in practice
 * (tailnet name, a LAN address or two, the mDNS name); the cap only keeps a
 * pathological interface list from bloating the QR code. */
const MAX_HOSTS = 8;
const ENDPOINT_KINDS = new Set<CompanionEndpointKind>(["hosted", "tailnet", "lan", "bonjour"]);

/** Keep the QR contract strict even though its input came from our own
 * sidecar. A public URL with credentials or a path is not a companion base
 * URL, and filtering it is safer than teaching the phone to reinterpret it. */
function qrEndpoints(endpoints: CompanionEndpoint[] | undefined): CompanionEndpoint[] {
  const seen = new Set<string>();
  const valid: CompanionEndpoint[] = [];

  for (const endpoint of endpoints ?? []) {
    if (
      !endpoint ||
      !ENDPOINT_KINDS.has(endpoint.kind) ||
      !Number.isInteger(endpoint.priority) ||
      endpoint.priority < 0 ||
      endpoint.priority > 1_000_000
    ) {
      continue;
    }

    try {
      const parsed = new URL(endpoint.url);
      const expectedProtocol = endpoint.kind === "hosted" ? "https:" : "http:";
      const explicitPort = parsed.port ? Number(parsed.port) : null;
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
      if (
        parsed.protocol !== expectedProtocol || !phoneHost(hostname) ||
        (endpoint.kind === "tailnet" && !hostname.endsWith(".ts.net")) ||
        (explicitPort !== null && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65_535)) ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash ||
        seen.has(parsed.origin)
      ) {
        continue;
      }
      seen.add(parsed.origin);
      valid.push({ url: parsed.origin, kind: endpoint.kind, priority: endpoint.priority });
    } catch {
      // One malformed advisory route must not invalidate an otherwise usable
      // pairing QR. It is simply omitted from the route walk.
    }
  }

  return valid.sort((left, right) => left.priority - right.priority).slice(0, MAX_HOSTS);
}

const deduplicatedHosts = (hosts: string[]): string[] => {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const host of hosts) {
    const normalized = host.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    values.push(normalized);
  }
  return values;
};

const directHTTPOrigin = (host: string, port: number): string => {
  const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${authority}:${port}`;
};

/** Select the route policy encoded into a QR. Automatic setup is deliberately
 * hosted-HTTPS only: Tailscale must be chosen explicitly and never replaces a
 * hosted route that is still provisioning. Explicit local setup promotes one
 * exact LAN/Bonjour endpoint, followed only by hosted upgrades; iOS then
 * refuses to spray the pairing credential onto any other cleartext route. */
export function companionPairingRoute(
  source: CompanionPairingRouteSource,
  mode: CompanionPairingRouteMode,
): CompanionPairingRoute | null {
  if (mode === "automatic") {
    const hosted = qrEndpoints(source.endpoints).filter((endpoint) => endpoint.kind === "hosted");
    const preferred = hosted[0] ?? null;
    if (!preferred) return null;

    const parsed = new URL(preferred.url);
    const address = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : 443;
    return {
      address,
      port,
      // Older phone builds ignore typed endpoints and assume cleartext HTTP
      // for every legacy host. A hosted authority on its TLS port therefore
      // fails closed instead of replaying the credential to Tailscale or LAN.
      hosts: deduplicatedHosts([
        address,
        ...hosted.map((endpoint) => new URL(endpoint.url).hostname),
      ]),
      endpoints: hosted,
    };
  }

  const advertised = qrEndpoints(source.endpoints);
  if (mode === "tailscale") {
    let preferred = advertised.find((endpoint) => endpoint.kind === "tailnet") ?? null;
    if (!preferred && source.tailnetName?.trim()) {
      preferred = qrEndpoints([{
        url: directHTTPOrigin(source.tailnetName.trim(), source.port),
        kind: "tailnet",
        priority: 0,
      }])[0] ?? null;
    }
    if (!preferred) return null;

    const parsed = new URL(preferred.url);
    const address = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : 80;
    const protectedRoutes = advertised.filter(
      (endpoint) => endpoint.url !== preferred.url && ["hosted", "tailnet"].includes(endpoint.kind),
    );
    const endpoints = [preferred, ...protectedRoutes].map((endpoint, index) => ({
      ...endpoint,
      priority: index * 100,
    }));
    return {
      address,
      port,
      // Legacy clients walk `hosts` without typed transport policy. Keep a
      // Tailscale-only QR from carrying LAN/Bonjour cleartext fallbacks where
      // its one-time credential could otherwise be replayed.
      hosts: deduplicatedHosts([
        address,
        ...(source.hosts ?? []).filter((host) =>
          host.trim().toLowerCase().replace(/\.$/, "").endsWith(".ts.net")
        ),
      ]),
      endpoints,
    };
  }

  let preferred = advertised.find((endpoint) => endpoint.kind === "lan")
    ?? (source.discovery?.advertising
      ? advertised.find((endpoint) => endpoint.kind === "bonjour")
      : null)
    ?? null;
  if (!preferred) {
    const fallbackHost = source.lan?.trim()
      || (source.discovery?.advertising
        ? source.hosts?.find((host) => host.trim().toLowerCase().endsWith(".local"))
        : null);
    if (!fallbackHost) return null;
    preferred = qrEndpoints([{
      url: directHTTPOrigin(fallbackHost.trim(), source.port),
      kind: fallbackHost.trim().toLowerCase().endsWith(".local") ? "bonjour" : "lan",
      priority: 0,
    }])[0] ?? null;
  }
  if (!preferred) return null;

  const parsed = new URL(preferred.url);
  const address = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 80;
  const protectedRoutes = advertised.filter(
    (endpoint) => endpoint.url !== preferred.url && endpoint.kind === "hosted",
  );
  const otherLocalRoutes = advertised.filter(
    (endpoint) => endpoint.url !== preferred.url && !["hosted", "tailnet"].includes(endpoint.kind),
  );
  const endpoints = [preferred, ...protectedRoutes, ...otherLocalRoutes].map((endpoint, index) => ({
    ...endpoint,
    priority: index * 100,
  }));
  return {
    address,
    port,
    // Choosing local must not smuggle a tailnet route into legacy clients.
    // Tailscale has its own explicit mode and consent copy.
    hosts: deduplicatedHosts([
      address,
      ...(source.hosts ?? []).filter((host) =>
        !host.trim().toLowerCase().replace(/\.$/, "").endsWith(".ts.net")
      ),
    ]),
    endpoints,
  };
}

/** Freeze the route represented by one pairing QR. Automatic setup must have
 * a validated hosted endpoint; otherwise a later state refresh cannot
 * reinterpret the same one-time credential as Tailscale or plain LAN. */
export function companionPairingRoutePin(
  source: CompanionPairingRouteSource,
  mode: CompanionPairingRouteMode,
): CompanionPairingRoutePin | null {
  const route = companionPairingRoute(source, mode);
  if (!route) return null;

  const endpoints = qrEndpoints(route.endpoints);
  const firstEndpoint = endpoints[0] ?? null;
  const protectedEndpoint = mode === "local"
    ? null
    : mode === "tailscale"
      ? endpoints.find((endpoint) => endpoint.kind === "tailnet") ?? null
      : firstEndpoint?.kind === "hosted"
        ? firstEndpoint
        : null;
  if (mode !== "local" && !protectedEndpoint) return null;

  return {
    route: { ...route, endpoints },
    protectedEndpoint,
  };
}

/** A pinned secure QR remains valid only while its exact chosen transport is
 * still advertised. Another protected endpoint is not silently substituted:
 * changing transport requires a fresh pairing attempt and credential. */
export function companionPairingRoutePinAvailable(
  source: Pick<CompanionPairingRouteSource, "endpoints">,
  pin: CompanionPairingRoutePin,
): boolean {
  if (!pin.protectedEndpoint) return true;
  return qrEndpoints(source.endpoints).some(
    (endpoint) => endpoint.kind === pin.protectedEndpoint?.kind
      && endpoint.url === pin.protectedEndpoint.url,
  );
}

/** URL-safe, unpadded base64 keeps the structured JSON smaller than query
 * escaping every quote and slash while remaining straightforward to decode
 * with Foundation on iOS. */
function encodeEndpoints(endpoints: CompanionEndpoint[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify(endpoints));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * A short-lived handoff from the trusted desktop pairing panel to the mobile
 * app. The code still has to be redeemed with the companion; putting it in
 * the link does not create or expose the long-lived device token.
 */
export function companionPairingLink({
  address,
  port,
  code,
  token,
  name,
  hosts,
  endpoints,
}: CompanionPairingLinkOptions): string | null {
  const host = address.trim();
  if (
    !phoneHost(host) ||
    !/^\d{6}$/.test(code) ||
    !/^murage_pair_[A-Za-z0-9_-]{43}$/.test(token) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  )
    return null;
  const dialableHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

  const url = new URL("murage://pair");
  url.searchParams.set("address", `${dialableHost}:${port}`);
  // The scanner uses the high-entropy token. The code remains in the link so
  // an older mobile build can still pair during a staggered desktop rollout.
  url.searchParams.set("token", token);
  url.searchParams.set("code", code);
  if (name?.trim()) url.searchParams.set("name", name.trim());
  // Comma-joined, which no hostname or IP literal can contain. Filtered
  // rather than refused: a bad candidate costs the phone one failed dial,
  // and dropping the whole link over it would break pairing entirely.
  const candidates = (hosts ?? [])
    .map((candidate) => candidate.trim())
    .filter((candidate) => phoneHost(candidate) && !/[,\[\]]/.test(candidate))
    .slice(0, MAX_HOSTS);
  if (candidates.length) url.searchParams.set("hosts", candidates.join(","));
  const routes = qrEndpoints(endpoints);
  if (routes.length) url.searchParams.set("endpoints", encodeEndpoints(routes));
  return url.toString();
}

/** Where a phone points its browser to reach this computer.
 *
 * Reported by the sidecar rather than derived here, and that is not
 * fussiness. The door's port is an env override, its scheme decides a cookie
 * attribute rather than describing one, and its dialable host is not its bind
 * host — under `tailscale serve` it binds loopback and answers on the
 * MagicDNS name. Three decisions taken in another process; a renderer that
 * reassembled them would be wrong the first time any one of them changed. */
export interface CompanionBrowserDoor {
  scheme: "http" | "https";
  host: string;
  port: number;
}

/** The default port for a scheme, which a URL does not spell out. */
const DEFAULT_PORT: Record<CompanionBrowserDoor["scheme"], number> = { http: 80, https: 443 };

/**
 * The link a phone actually follows: `<scheme>://<host>:<port>/enter#<token>`.
 *
 * This is the other half of `companionPairingLink`, and it exists because
 * that one hands out a `murage://` URL for an app this repository no longer
 * contains. Scanning it on a phone opens nothing. The browser door's
 * first-contact page is a real destination that a real camera app can open,
 * and this is its address.
 *
 * The credential rides in the **fragment**, which is the entire security
 * design of `/enter` and not a formatting choice. A fragment is never sent to
 * a server, so it cannot reach an access log, a proxy, or a `Referer` header —
 * and the page's first act, before any network call, is to strip it out of
 * the address bar and the session history. Putting the same token in a query
 * string would undo all of that silently.
 *
 * Everything is validated before a URL is built, on the same principle
 * `companionPairingLink` uses: a malformed link is a QR code someone points a
 * phone at and gets a blank page from, with no way to tell what went wrong.
 * `null` is a state the caller can render — "the door is not ready" — and a
 * broken string is not.
 */
export function companionBrowserLink(
  door: CompanionBrowserDoor | null | undefined,
  token: string | undefined | null,
): string | null {
  const origin = companionDoorUrl(door);
  if (!origin || !token || !/^murage_pair_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return `${origin}/enter#${token}`;
}

export function phonePageDoor(door: CompanionBrowserDoor | null | undefined): CompanionBrowserDoor | null {
  if (!door || (door.scheme !== "http" && door.scheme !== "https")) return null;
  if (!Number.isInteger(door.port) || door.port < 1 || door.port > 65_535) return null;
  return typeof door.host === "string" && phoneHost(door.host.trim()) ? door : null;
}

export function companionDoorUrl(source: CompanionBrowserDoor | null | undefined): string | null {
  const door = phonePageDoor(source);
  if (!door) return null;
  const host = door.host.trim();
  const dialable = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const port = door.port === DEFAULT_PORT[door.scheme] ? "" : `:${door.port}`;
  return `${door.scheme}://${dialable}${port}`;
}
