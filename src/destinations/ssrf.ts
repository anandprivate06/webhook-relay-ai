/**
 * SSRF guard for outbound HTTP destinations.
 *
 * - Only `http:` and `https:` URLs, and no credentials in the URL.
 * - The hostname is resolved and *every* resolved address must be public. The address that passes
 *   the check is the one the socket connects to (the check runs inside the socket `lookup`), so a
 *   DNS answer cannot change between check and connect (DNS rebinding).
 * - Blocked: loopback, private (RFC 1918, ULA), link-local (incl. 169.254.169.254 metadata),
 *   CGNAT, multicast, reserved, unspecified, and IPv4-mapped/NAT64 forms of those.
 * - `allowPrivateNetwork: true` on a destination disables the address check (protocol check stays).
 */
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

export class SsrfError extends Error {
  override name = "SsrfError";
}

const blocked = new BlockList();
// IPv4
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local + cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
// IPv6
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local (incl. fd00:ec2::254 metadata)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
  ["2001:db8::", 32], // documentation
  ["100::", 64], // discard
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

function embeddedIPv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d)
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return dotted[1] as string;
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = Number.parseInt(hex[1] as string, 16);
    const lo = Number.parseInt(hex[2] as string, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** True if the IP literal must not be contacted. Unparseable input counts as blocked. */
export function isBlockedAddress(ip: string): boolean {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = isIP(bare);
  if (family === 4) return blocked.check(bare, "ipv4");
  if (family === 6) {
    const v4 = embeddedIPv4(bare);
    if (v4) return blocked.check(v4, "ipv4");
    return blocked.check(bare, "ipv6");
  }
  return true;
}

export interface UrlCheckOptions {
  allowPrivateNetwork?: boolean;
}

/** Synchronous checks on the URL itself (protocol, credentials, literal IPs). */
export function assertSafeUrl(raw: string, opts: UrlCheckOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError(`protocol ${url.protocol} is not allowed (http and https only)`);
  }
  if (url.username || url.password) throw new SsrfError("credentials in URL are not allowed");
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (!opts.allowPrivateNetwork && isIP(host) && isBlockedAddress(host)) {
    throw new SsrfError("destination address is private, loopback, link-local or reserved");
  }
  if (!opts.allowPrivateNetwork && /^(localhost|.*\.localhost)$/i.test(host)) {
    throw new SsrfError("destination host is loopback");
  }
  return url;
}

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

/**
 * A `lookup` function for `http.request` that rejects connections to blocked addresses.
 * Every resolved address must be allowed; the first one is used to connect.
 */
export function guardedLookup(
  opts: UrlCheckOptions & { resolver?: Resolver } = {},
): LookupFunction {
  const resolver = opts.resolver ?? systemResolver;
  return ((
    hostname: string,
    options: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ) => {
    resolver(hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(new SsrfError(`no addresses for ${hostname}`));
          return;
        }
        if (!opts.allowPrivateNetwork) {
          const bad = addresses.find((a) => isBlockedAddress(a.address));
          if (bad) {
            callback(
              new SsrfError(
                "destination resolves to a private, loopback, link-local or reserved address",
              ),
            );
            return;
          }
        }
        if (options?.all) callback(null, addresses);
        else {
          const first = addresses[0] as { address: string; family: number };
          callback(null, first.address, first.family);
        }
      },
      (err: unknown) => callback(err as Error),
    );
  }) as unknown as LookupFunction;
}
