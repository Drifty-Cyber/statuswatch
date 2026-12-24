import { lookup, Resolver as NodeResolver } from "node:dns/promises";
import { BlockList } from "node:net";
import { isIp, isPublicIp } from "./ip-ranges";

export class BlockedTarget extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedTarget";
  }
}

/** Every A and AAAA address for the host. Empty when it does not resolve. */
export type Resolver = (host: string) => Promise<string[]>;

export const dnsResolver: Resolver = async (host) => {
  const resolver = new NodeResolver({ timeout: 2000, tries: 2 });
  const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  let addresses = answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));

  if (addresses.length === 0) {
    try {
      addresses = (await lookup(host, { all: true })).map((entry) => entry.address);
    } catch {
      addresses = [];
    }
  }

  return [...new Set(addresses)];
};

export type VettedTarget = {
  scheme: "http" | "https" | "tcp";
  host: string;
  port: number;
  /** The connection must use exactly this address, never re-resolve the host. */
  ip: string;
  url: string | null;
};

/** Ports of internal services that a TCP monitor may not probe. */
const BLOCKED_TCP_PORTS = new Set([
  0, 19, 22, 23, 25, 111, 135, 137, 138, 139, 445, 465, 587,
  2049, 2375, 2376, 2379, 2380, 3306, 4369, 5432, 5672, 5984,
  6379, 6443, 9000, 9042, 9200, 9300, 10250, 10255, 11211,
  15672, 25672, 27017, 27018, 50070,
]);

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata", "instance-data", "metadata.google.internal"]);

const BLOCKED_SUFFIXES = [".localhost", ".internal", ".local", ".localdomain", ".home.arpa"];

const INVALID_URL = "The URL is not valid.";

// ASCII only: Unicode case mapping turns some non-ASCII letters (Kelvin sign) into ASCII ones.
const asciiLower = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

export class TargetGuard {
  constructor(
    private readonly resolver: Resolver,
    private readonly allowPrivateNetworks = false,
  ) {}

  async vetUrl(url: string): Promise<VettedTarget> {
    if (Buffer.byteLength(url) > 2048 || /[\x00-\x20\x7f\\]/.test(url)) {
      throw new BlockedTarget("The URL contains characters that are not allowed.");
    }

    // Read the authority from the raw string: new URL() silently rewrites numeric and odd hosts.
    const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(url);
    if (!match || match[2] === "") throw new BlockedTarget(INVALID_URL);

    const scheme = asciiLower(match[1]);
    if (scheme !== "http" && scheme !== "https") {
      throw new BlockedTarget("Only http and https URLs can be monitored.");
    }

    const authority = match[2];
    if (authority.includes("@")) {
      throw new BlockedTarget("URLs with embedded credentials are not allowed.");
    }

    const parts = /^(\[[^\]]*\]|[^:[\]]*)(?::([0-9]{1,5}))?$/.exec(authority);
    if (!parts || parts[1] === "") throw new BlockedTarget(INVALID_URL);

    const rawHost = parts[1];
    const defaultPort = scheme === "https" ? 443 : 80;
    const port = parts[2] === undefined ? defaultPort : Number(parts[2]);
    if (port > 65535) throw new BlockedTarget(INVALID_URL);
    this.assertPortRange(port);

    const host = this.normaliseHost(rawHost);
    assertSameAuthority(url, scheme, rawHost, port, defaultPort);
    const ip = await this.vetHost(host);

    return { scheme, host, port, ip, url };
  }

  async vetHostPort(host: string, port: number): Promise<VettedTarget> {
    if (BLOCKED_TCP_PORTS.has(port) && !this.allowPrivateNetworks) {
      throw new BlockedTarget(`Port ${port} is reserved for internal services and cannot be monitored.`);
    }

    this.assertPortRange(port);
    const normalised = this.normaliseHost(host);
    const ip = await this.vetHost(normalised);

    return { scheme: "tcp", host: normalised, port, ip, url: null };
  }

  private assertPortRange(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new BlockedTarget("The port must be between 1 and 65535.");
    }
  }

  private async vetHost(host: string): Promise<string> {
    if (isIp(host)) {
      this.assertAllowed(host);
      return host;
    }

    if (
      !this.allowPrivateNetworks &&
      (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix)))
    ) {
      throw new BlockedTarget("This host is not allowed.");
    }

    const addresses = await this.resolver(host);
    if (addresses.length === 0) throw new BlockedTarget("The host name does not resolve.");

    // Every answer must be safe: the attacker decides which one a client would pick.
    for (const ip of addresses) this.assertAllowed(ip);

    return addresses[0];
  }

  private assertAllowed(ip: string): void {
    if (!isIp(ip)) throw new BlockedTarget("The host resolved to an invalid address.");

    if (!this.allowPrivateNetworks && !isPublicIp(ip)) {
      throw new BlockedTarget("The target resolves to a blocked address (private, loopback, link-local or reserved).");
    }
  }

  private normaliseHost(raw: string): string {
    let host = asciiLower(raw.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, ""));

    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    let end = host.length;
    while (end > 0 && host[end - 1] === ".") end--;
    host = host.slice(0, end);

    if (host === "" || host.length > 253) throw new BlockedTarget("The host name is not valid.");
    if (isIp(host)) return host;

    // Shorthand or encoded IPv4 forms (2130706433, 0x7f.1, 127.1, 0177.0.0.1) are read by some
    // clients as loopback. Only canonical dotted quads are accepted as literals.
    if (/^(0x[0-9a-f]*|[0-9]+)(\.(0x[0-9a-f]*|[0-9]*))*$/.test(host)) {
      throw new BlockedTarget("Numeric host names must be written as a standard IP address.");
    }

    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)) {
      throw new BlockedTarget("The host name is not valid.");
    }

    return host;
  }
}

// Fail closed unless the WHATWG parser sees the same target as the raw checks did.
function assertSameAuthority(url: string, scheme: string, rawHost: string, port: number, defaultPort: number): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BlockedTarget(INVALID_URL);
  }

  const samePort = (parsed.port === "" ? defaultPort : Number(parsed.port)) === port;
  if (parsed.protocol !== `${scheme}:` || parsed.username !== "" || parsed.password !== "" || !samePort) {
    throw new BlockedTarget(INVALID_URL);
  }

  if (!sameHost(rawHost, parsed.hostname)) throw new BlockedTarget(INVALID_URL);
}

function sameHost(raw: string, parsed: string): boolean {
  if (asciiLower(raw) === parsed) return true;

  // IPv6 has several spellings of one address, so compare the addresses themselves.
  const a = raw.slice(1, -1);
  const b = parsed.slice(1, -1);
  if (!raw.startsWith("[") || !parsed.startsWith("[") || !isIp(a) || !a.includes(":") || !isIp(b)) return false;

  const list = new BlockList();
  list.addAddress(a, "ipv6");
  return list.check(b, "ipv6");
}
