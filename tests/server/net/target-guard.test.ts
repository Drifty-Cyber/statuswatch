import { describe, expect, it } from "vitest";
import { isIp, isPublicIp } from "../../../src/server/net/ip-ranges";
import { BlockedTarget, TargetGuard } from "../../../src/server/net/target-guard";

function guard(dns: Record<string, string[]> = {}, allowPrivate = false): TargetGuard {
  return new TargetGuard(async (host) => dns[host] ?? (host === "example.com" ? ["93.184.215.14"] : []), allowPrivate);
}

describe("ip ranges", () => {
  it.each([
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "169.254.170.2", "100.64.0.1", "0.0.0.0", "0.1.2.3", "224.0.0.1",
    "255.255.255.255", "240.0.0.1", "198.18.0.1", "192.0.2.1", "203.0.113.9",
    "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
    "::ffff:169.254.169.254", "64:ff9b::7f00:1", "2002:7f00:1::", "ff02::1", "2001:db8::1", "::127.0.0.1",
    "192.0.0.1", "192.88.99.1", "198.51.100.1", "64:ff9b:1::1", "100::1", "2001::1", "fec0::1",
    "3fff::1", "4000::1", "::ffff:8.8.8.8", "fe80::1%eth0", "2606:4700:4700::1111%1", "127.1", "01.1.1.1", "",
  ])("blocks non-public address %s", (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });

  it.each(["93.184.215.14", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4009:820::200e"])(
    "allows public address %s",
    (ip) => {
      expect(isPublicIp(ip)).toBe(true);
    },
  );

  it("rejects zone ids", () => {
    expect(isIp("fe80::1%eth0")).toBe(false);
    expect(isIp("fe80::1")).toBe(true);
  });
});

describe("TargetGuard", () => {
  const rejected: [string, string, Record<string, string[]>?][] = [
    ["loopback literal", "http://127.0.0.1/"],
    ["metadata literal", "http://169.254.169.254/latest/meta-data/"],
    ["ipv6 loopback", "http://[::1]:8080/"],
    ["ipv4-mapped ipv6", "http://[::ffff:127.0.0.1]/"],
    ["decimal ip", "http://2130706433/"],
    ["hex ip", "http://0x7f000001/"],
    ["short ip", "http://127.1/"],
    ["octal ip", "http://0177.0.0.1/"],
    ["localhost", "http://localhost:3000/"],
    ["sub.localhost", "http://api.localhost/"],
    ["gcp metadata", "http://metadata.google.internal/computeMetadata/v1/"],
    ["internal suffix", "https://db.internal/"],
    ["dns to private", "https://intranet.example.com/", { "intranet.example.com": ["10.1.2.3"] }],
    ["dns to metadata", "https://rebind.example.com/", { "rebind.example.com": ["169.254.169.254"] }],
    ["mixed answers", "https://mixed.example.com/", { "mixed.example.com": ["93.184.215.14", "127.0.0.1"] }],
    ["unresolvable", "https://nope.example.com/", { "nope.example.com": [] }],
    ["invalid answer", "https://odd.example.com/", { "odd.example.com": ["fe80::1%eth0"] }],
    ["ftp scheme", "ftp://example.com/file"],
    ["file scheme", "file:///etc/passwd"],
    ["gopher scheme", "gopher://example.com/"],
    ["credentials", "https://user:pass@example.com/"],
    ["empty userinfo", "https://@example.com/"],
    ["backslash trick", "https://example.com\\@127.0.0.1/"],
    ["backslash authority", "https:\\\\example.com/"],
    ["whitespace", "https://exa mple.com/"],
    ["tab", "https://exam\tple.com/"],
    ["newline", "https://example.com\n/"],
    ["leading space", " https://example.com/"],
    ["no host", "https:///path"],
    ["extra slash", "http:////example.com/"],
    ["no slashes", "http:example.com"],
    ["full-width digits", "http://\uff11\uff12\uff17.0.0.1/"],
    ["ideographic dot", "http://example\u3002com/"],
    ["kelvin sign", "http://\u212a.example.com/", { "k.example.com": ["93.184.215.14"] }],
    ["percent-encoded host", "http://%31%32%37.0.0.1/"],
    ["loopback trailing dot", "http://127.0.0.1./"],
    ["localhost trailing dots", "http://localhost../"],
    ["numeric last label", "http://foo.123/", { "foo.123": ["93.184.215.14"] }],
    ["zone id", "http://[fe80::1%25eth0]/"],
    ["bracketed name", "http://[example.com]/"],
    ["empty port", "http://example.com:/"],
    ["port zero", "http://example.com:0/"],
    ["port too large", "http://example.com:65536/"],
    ["signed port", "http://example.com:+80/"],
    ["two ports", "http://example.com:80:81/"],
    ["too long", `http://example.com/${"a".repeat(2048)}`],
  ];

  it.each(rejected)("rejects %s", async (_name, url, dns) => {
    await expect(guard(dns).vetUrl(url)).rejects.toThrow(BlockedTarget);
  });

  it("accepts a normal public URL and pins the vetted address", async () => {
    const url = "https://status.example.com/health";
    await expect(guard({ "status.example.com": ["93.184.215.14"] }).vetUrl(url)).resolves.toEqual({
      scheme: "https",
      host: "status.example.com",
      port: 443,
      ip: "93.184.215.14",
      url,
    });
  });

  it("agrees with WHATWG on case, trailing dots and IPv6 spellings", async () => {
    await expect(guard().vetUrl("HTTP://EXAMPLE.com.:80/")).resolves.toMatchObject({ host: "example.com", port: 80 });
    await expect(guard().vetUrl("http://[2606:4700:4700:0:0:0:0:1111]:8080/")).resolves.toMatchObject({
      ip: "2606:4700:4700:0:0:0:0:1111",
      port: 8080,
    });
  });

  it.each([22, 25, 3306, 5432, 6379, 11211, 9200, 27017, 2375, 10250])("blocks internal TCP port %i", async (port) => {
    await expect(guard().vetHostPort("example.com", port)).rejects.toThrow(
      `Port ${port} is reserved for internal services and cannot be monitored.`,
    );
  });

  it.each([-1, 65536, 1.5, Number.NaN])("blocks TCP port %s", async (port) => {
    await expect(guard().vetHostPort("example.com", port)).rejects.toThrow("The port must be between 1 and 65535.");
  });

  it("blocks TCP targets on private hosts", async () => {
    const g = guard({ "db.example.com": ["192.168.0.10"] });
    await expect(g.vetHostPort("db.example.com", 8443)).rejects.toThrow(BlockedTarget);
  });

  it("allows a public TCP target", async () => {
    await expect(guard().vetHostPort("example.com", 443)).resolves.toEqual({
      scheme: "tcp",
      host: "example.com",
      port: 443,
      ip: "93.184.215.14",
      url: null,
    });
  });

  it("lets self-hosters opt in to private networks", async () => {
    const g = guard({ "nas.lan.example": ["192.168.1.20"] }, true);
    await expect(g.vetUrl("http://nas.lan.example/")).resolves.toMatchObject({ ip: "192.168.1.20" });
  });
});
