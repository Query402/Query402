import { BlockList, isIP } from "node:net";
import type { Request } from "express";

/**
 * Client address resolution for rate limiting.
 *
 * Forwarding headers (`X-Forwarded-For`, `Forwarded`) are set by whoever sends the
 * request, so a public client can put any address in them. They are ignored unless
 * the direct peer is a proxy that the operator listed in `TRUSTED_PROXIES`, and even
 * then only the hops appended by trusted proxies are believed.
 */

export type ForwardedHeader = "x-forwarded-for" | "forwarded";

export type TrustedProxyConfig = {
  /** Addresses and ranges whose forwarding headers are believed. */
  proxies: BlockList;
  /** Which forwarding header the trusted proxies set. Only this one is read. */
  header: ForwardedHeader;
};

export const UNKNOWN_CLIENT = "unknown-client";

const MAX_TRUSTED_PROXY_ENTRIES = 100;
// Forwarding chains longer than this are not walked; the resolver stops at the
// last trusted hop it reached, which is the conservative answer.
const MAX_FORWARDED_HOPS = 32;

const PRESETS: Record<string, string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]
};

/**
 * Normalizes one textual address to a canonical IP string, or returns undefined
 * when it is not a literal IPv4/IPv6 address.
 *
 * Accepts the forms that appear in sockets and forwarding headers: optional
 * surrounding quotes, `[v6]` brackets, `:port` / `]:port` suffixes and IPv6
 * zone ids. IPv4-mapped IPv6 (`::ffff:203.0.113.7`) collapses to the IPv4 form so
 * one client cannot hold two rate-limit buckets.
 */
export function normalizeIpAddress(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  let candidate = value.trim();
  if (candidate.startsWith('"') && candidate.endsWith('"') && candidate.length >= 2) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate) return undefined;

  if (candidate.startsWith("[")) {
    const end = candidate.indexOf("]");
    if (end === -1) return undefined;
    const rest = candidate.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return undefined;
    candidate = candidate.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  }

  const zoneIndex = candidate.indexOf("%");
  if (zoneIndex !== -1) candidate = candidate.slice(0, zoneIndex);

  const family = isIP(candidate);
  if (family === 4) return candidate;
  if (family !== 6) return undefined;

  // The URL parser gives the canonical compressed, lowercase IPv6 form.
  const canonical = new URL(`http://[${candidate}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  return canonical;
}

function addEntry(list: BlockList, entry: string) {
  const preset = PRESETS[entry.toLowerCase()];
  if (preset) {
    for (const range of preset) addEntry(list, range);
    return;
  }

  const slash = entry.indexOf("/");
  const addressPart = slash === -1 ? entry : entry.slice(0, slash);
  // A list entry must be a plain address literal (no brackets, ports or zones) so
  // it is unambiguous what it covers.
  const family = isIP(addressPart);
  if (family === 0) {
    throw new Error(`TRUSTED_PROXIES contains an invalid address: ${entry}`);
  }
  const type = family === 6 ? "ipv6" : "ipv4";
  // Keep the entry's own family for subnets (a v6 range stays v6); single
  // addresses are stored canonically so mapped forms match their IPv4 peers.
  const address = slash === -1 ? (normalizeIpAddress(addressPart) as string) : addressPart;
  if (slash === -1) {
    list.addAddress(address, address.includes(":") ? "ipv6" : "ipv4");
    return;
  }

  const prefixText = entry.slice(slash + 1);
  const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN;
  const maxPrefix = type === "ipv6" ? 128 : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
    throw new Error(`TRUSTED_PROXIES contains an invalid CIDR prefix: ${entry}`);
  }
  list.addSubnet(address, prefix, type);
}

/**
 * Parses `TRUSTED_PROXIES`: a comma-separated list of IP addresses, CIDR ranges and
 * the presets `loopback`, `linklocal` and `uniquelocal`. Empty means no proxy is
 * trusted and forwarding headers are always ignored (the default).
 */
export function parseTrustedProxies(
  value = "",
  header: ForwardedHeader = "x-forwarded-for"
): TrustedProxyConfig | undefined {
  const entries = [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    )
  ];
  if (entries.length === 0) return undefined;
  if (entries.length > MAX_TRUSTED_PROXY_ENTRIES) {
    throw new Error(`TRUSTED_PROXIES exceeds the maximum of ${MAX_TRUSTED_PROXY_ENTRIES} entries`);
  }

  const proxies = new BlockList();
  for (const entry of entries) addEntry(proxies, entry);
  return { proxies, header };
}

function isTrusted(config: TrustedProxyConfig, address: string): boolean {
  return config.proxies.check(address, address.includes(":") ? "ipv6" : "ipv4");
}

function headerValues(req: Request, name: string): string[] {
  const raw = req.headers[name];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

/** Hops from `X-Forwarded-For`, client first, nearest proxy last. */
function parseXForwardedFor(req: Request): string[] {
  return headerValues(req, "x-forwarded-for").flatMap((value) => value.split(","));
}

/** Hops from RFC 7239 `Forwarded`, client first, nearest proxy last. */
function parseForwarded(req: Request): string[] {
  const hops: string[] = [];
  for (const value of headerValues(req, "forwarded")) {
    for (const element of value.split(",")) {
      let forValue = "";
      for (const pair of element.split(";")) {
        const eq = pair.indexOf("=");
        if (eq === -1) continue;
        if (pair.slice(0, eq).trim().toLowerCase() === "for") {
          forValue = pair.slice(eq + 1).trim();
        }
      }
      // An element without `for=` (or with an obfuscated/unknown node) still
      // counts as a hop; it normalizes to undefined and stops the walk.
      hops.push(forValue);
    }
  }
  return hops;
}

/**
 * Returns the normalized address that rate limiting should key on.
 *
 * Without a trusted-proxy config this is always the socket peer. With one, the
 * forwarding chain is walked from the nearest hop outwards while each hop is a
 * trusted proxy; the first untrusted address is the client. A malformed hop stops
 * the walk at the last trusted address, so garbage never becomes an identity.
 */
export function resolveClientAddress(req: Request, trusted?: TrustedProxyConfig): string {
  const peer = normalizeIpAddress(req.socket?.remoteAddress);
  if (!peer) return UNKNOWN_CLIENT;
  if (!trusted || !isTrusted(trusted, peer)) return peer;

  const hops = trusted.header === "forwarded" ? parseForwarded(req) : parseXForwardedFor(req);
  let current = peer;
  let walked = 0;
  for (let index = hops.length - 1; index >= 0; index -= 1) {
    if (!isTrusted(trusted, current) || walked >= MAX_FORWARDED_HOPS) break;
    const next = normalizeIpAddress(hops[index]);
    if (!next) break;
    current = next;
    walked += 1;
  }
  return current;
}
