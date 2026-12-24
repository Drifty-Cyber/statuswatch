import { BlockList, isIP } from "node:net";

// Explicit lists (ADR 0005): built-in "private" checks miss CGNAT, benchmarking, NAT64, 6to4 and others.
const BLOCKED_V4 = [
  "0.0.0.0/8", // "this network", 0.0.0.0 reaches localhost on Linux
  "10.0.0.0/8", // private
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, includes 169.254.169.254 cloud metadata
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.88.99.0/24", // 6to4 relay anycast
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, includes 255.255.255.255 broadcast
];

const BLOCKED_V6 = [
  "::/96", // unspecified, loopback and deprecated IPv4-compatible
  "::ffff:0:0/96", // IPv4-mapped: would bypass the IPv4 list
  "64:ff9b::/96", // NAT64 well-known prefix
  "64:ff9b:1::/48", // local-use NAT64
  "100::/64", // discard
  "2001::/23", // IETF protocol assignments, includes Teredo
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4: embeds an IPv4 address
  "fc00::/7", // unique local, includes fd00:ec2::254 (AWS metadata)
  "fe80::/10", // link-local
  "fec0::/10", // deprecated site-local
  "ff00::/8", // multicast
  "3fff::/20", // documentation
];

// One list per family: an IPv4-mapped IPv6 subnet in a shared list can match every IPv4 address.
function blockList(cidrs: string[], family: "ipv4" | "ipv6"): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [network, bits] = cidr.split("/");
    list.addSubnet(network, Number(bits), family);
  }
  return list;
}

const blockedV4 = blockList(BLOCKED_V4, "ipv4");
const blockedV6 = blockList(BLOCKED_V6, "ipv6");
const globalUnicastV6 = blockList(["2000::/3"], "ipv6");

export function isIp(value: string): boolean {
  // Zone ids select a local interface, so they are never a valid remote target.
  return !value.includes("%") && isIP(value) !== 0;
}

/** True only for a syntactically valid, globally routable unicast address. */
export function isPublicIp(ip: string): boolean {
  if (!isIp(ip)) return false;
  if (isIP(ip) === 4) return !blockedV4.check(ip, "ipv4");
  return globalUnicastV6.check(ip, "ipv6") && !blockedV6.check(ip, "ipv6");
}
