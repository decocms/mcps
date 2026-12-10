/**
 * Outbound URL guard.
 *
 * The site URL comes from a connection's configuration and the media URL from
 * an agent, so neither is trusted: this MCP runs inside our network and must
 * not be usable to reach it. Every URL it fetches must be HTTPS on the default
 * port, carry no credentials, and resolve only to public addresses.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
];

function ipv4ToInt(ip: string): number {
  return (
    ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0
  );
}

const PRIVATE_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

function isPrivateV4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

function isPrivateV6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  // IPv4-mapped / translated addresses: judge the embedded IPv4 address.
  const mapped = lower.match(/^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateV4(mapped[1]);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(lower)) return true;
  const first = Number.parseInt(lower.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

/** True for loopback, private, link-local and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateV4(ip);
  if (version === 6) return isPrivateV6(ip);
  return true;
}

/**
 * Checks the shape of a URL without touching the network: HTTPS, default
 * port, no embedded credentials, and a hostname that is not obviously local.
 */
export function assertSafeUrlShape(raw: string, what = "URL"): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UnsafeUrlError(`${what} is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new UnsafeUrlError(
      `${what} must use https:// (got ${url.protocol.replace(":", "")}).`,
    );
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError(
      `${what} must not contain a username or password.`,
    );
  }
  if (url.port && url.port !== "443") {
    throw new UnsafeUrlError(`${what} must use the default HTTPS port.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix)) ||
    (isIP(host) !== 0 && isPrivateAddress(host)) ||
    (isIP(host) === 0 && !host.includes("."))
  ) {
    throw new UnsafeUrlError(
      `${what} points to a private or local host (${host}).`,
    );
  }
  return url;
}

type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map(
    (entry) => entry.address,
  );

/**
 * Full check: shape, then DNS. Every address the hostname resolves to must be
 * public, so a public name pointing at 127.0.0.1 or 169.254.169.254 is refused.
 */
export async function assertSafeUrl(
  raw: string,
  what = "URL",
  resolve: Resolver = defaultResolver,
): Promise<URL> {
  const url = assertSafeUrlShape(raw, what);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return url;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new UnsafeUrlError(`${what} host ${host} does not resolve.`);
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new UnsafeUrlError(
      `${what} host ${host} resolves to a private address.`,
    );
  }
  return url;
}

/**
 * Normalizes the configured site address to its base: no query, no hash, no
 * trailing slash, and without a pasted `/wp-admin` or `/wp-json` suffix.
 */
export function normalizeSiteUrl(raw: string): string {
  const url = assertSafeUrlShape(raw, "siteUrl");
  const path = url.pathname
    .replace(/\/(wp-admin|wp-json|wp-login\.php)(\/.*)?$/, "")
    .replace(/\/+$/, "");
  return `${url.origin}${path}`;
}
