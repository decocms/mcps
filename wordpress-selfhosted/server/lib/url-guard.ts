/**
 * Outbound URL guard.
 *
 * The site URL comes from a connection's configuration and the media URL from
 * an agent, so neither is trusted: this MCP runs inside our network and must
 * not be usable to reach it. Every URL it fetches must be HTTPS on the default
 * port, carry no credentials, and resolve only to public addresses.
 *
 * Runs on Cloudflare Workers, which have no `node:dns`: names are resolved
 * over DNS-over-HTTPS (Cloudflare's resolver, the one Workers' own `fetch`
 * uses), and any resolver failure refuses the URL.
 */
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

/** The eight 16-bit groups of an IPv6 address (zone id dropped), or null. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0];
  // A trailing dotted IPv4 (::ffff:1.2.3.4) becomes two groups.
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[2]);
    text = `${dotted[1]}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part ? part.split(":").map((group) => Number.parseInt(group, 16)) : [];
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const groups =
    halves.length === 2
      ? [
          ...head,
          ...Array.from({ length: 8 - head.length - tail.length }, () => 0),
          ...tail,
        ]
      : head;
  if (groups.length !== 8 || groups.some((g) => !(g >= 0 && g <= 0xffff))) {
    return null;
  }
  return groups;
}

const v4From = (high: number, low: number) =>
  `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;

function isPrivateV6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zeros = (from: number, to: number) =>
    g.slice(from, to).every((group) => group === 0);

  // Addresses that carry an IPv4 address: judge that address.
  if (zeros(0, 6)) {
    // ::/96 (IPv4-compatible), including :: and ::1.
    return g[6] === 0 || isPrivateV4(v4From(g[6], g[7]));
  }
  if (zeros(0, 5) && g[5] === 0xffff) return isPrivateV4(v4From(g[6], g[7])); // ::ffff:0:0/96 mapped
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) {
    return isPrivateV4(v4From(g[6], g[7])); // ::ffff:0:0:0/96 translated
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    // 64:ff9b::/96 NAT64; 64:ff9b:1::/48 is local-use NAT64.
    return !zeros(2, 6) || isPrivateV4(v4From(g[6], g[7]));
  }
  if (g[0] === 0x2002) return isPrivateV4(v4From(g[1], g[2])); // 6to4

  return (
    (g[0] === 0x2001 && g[1] === 0) || // 2001::/32 Teredo (obfuscated IPv4)
    (g[0] === 0x2001 && g[1] === 0xdb8) || // 2001:db8::/32 documentation
    (g[0] & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (g[0] & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (g[0] & 0xffc0) === 0xfec0 || // fec0::/10 site-local (deprecated)
    (g[0] & 0xff00) === 0xff00 // ff00::/8 multicast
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

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT_MS = 5_000;
const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
const DNS_NOERROR = 0;
const DNS_NXDOMAIN = 3;

interface DohAnswer {
  type?: number;
  data?: string;
}

interface DohResponse {
  Status?: number;
  Answer?: DohAnswer[];
}

/**
 * Resolves a name to its A and AAAA addresses over DNS-over-HTTPS (JSON API).
 * CNAME chains are followed by the resolver; only the address records of the
 * answer are returned. Fails closed: an HTTP error, a DNS error other than
 * NXDOMAIN, or a malformed answer throws, and so does a name with no address.
 */
export function createDohResolver(
  fetchImpl: typeof fetch = fetch,
  endpoint: string = DOH_URL,
): Resolver {
  const query = async (host: string, type: "A" | "AAAA") => {
    const url = new URL(endpoint);
    url.searchParams.set("name", host);
    url.searchParams.set("type", type);
    const res = await fetchImpl(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`DoH ${type} ${host}: HTTP ${res.status}`);
    const body = (await res.json()) as DohResponse;
    if (body.Status === DNS_NXDOMAIN) return [];
    if (body.Status !== DNS_NOERROR) {
      throw new Error(`DoH ${type} ${host}: DNS status ${body.Status}`);
    }
    const wanted = type === "A" ? DNS_TYPE_A : DNS_TYPE_AAAA;
    return (body.Answer ?? [])
      .filter((answer) => answer.type === wanted)
      .map((answer) => String(answer.data ?? ""));
  };

  return async (host) => {
    const [v4, v6] = await Promise.all([query(host, "A"), query(host, "AAAA")]);
    const addresses = [...v4, ...v6];
    if (addresses.length === 0) throw new Error(`${host} has no address`);
    return addresses;
  };
}

const defaultResolver: Resolver = (host) => createDohResolver()(host);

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
