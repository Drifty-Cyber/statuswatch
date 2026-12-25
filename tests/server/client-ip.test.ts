import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIpFrom, normaliseIp, warnAboutSharedLimits } from "@/server/client-ip";
import * as logging from "@/server/log";

afterEach(() => {
  vi.unstubAllEnvs();
});

const from = (headers: Record<string, string>) => clientIpFrom(new Headers(headers));
const env = (vercel: string, header = "") => {
  vi.stubEnv("VERCEL", vercel);
  vi.stubEnv("CLIENT_IP_HEADER", header);
};

describe("clientIpFrom", () => {
  const forged = { "x-forwarded-for": "6.6.6.6", "x-real-ip": "6.6.6.6", "x-vercel-forwarded-for": "6.6.6.6", forwarded: "for=6.6.6.6" };

  it("ignores every forwarding header without configuration", () => {
    env("");

    expect(from(forged)).toBe("unknown");
  });

  it("believes only x-vercel-forwarded-for on Vercel, whatever else is configured", () => {
    env("1", "x-forwarded-for");

    expect(from({ ...forged, "x-vercel-forwarded-for": "198.51.100.7" })).toBe("198.51.100.7");
    expect(from({ "x-forwarded-for": "6.6.6.6" })).toBe("unknown");
  });

  it("reads the configured proxy header only", () => {
    env("", "x-real-ip");

    expect(from({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "6.6.6.6" })).toBe("198.51.100.7");
    expect(from({ "x-forwarded-for": "6.6.6.6" })).toBe("unknown");
  });

  it("takes the last entry, which the trusted proxy added", () => {
    env("", "x-forwarded-for");

    expect(from({ "x-forwarded-for": "6.6.6.6, 7.7.7.7,  198.51.100.7 " })).toBe("198.51.100.7");
    expect(from({ "x-forwarded-for": "6.6.6.6, garbage" })).toBe("unknown");
    expect(from({ "x-forwarded-for": "6.6.6.6," })).toBe("unknown");
  });
});

describe("normaliseIp", () => {
  it("groups IPv6 by /64, however it is written", () => {
    const group = "2001:db8:1:2::/64";

    for (const ip of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2:0:0:0:9"]) expect(normaliseIp(ip)).toBe(group);
    expect(normaliseIp("2001:db8:1:3::1")).not.toBe(group);
    expect(normaliseIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(normaliseIp("::1")).toBe("0:0:0:0::/64");
  });

  it("reads a mapped IPv4 address as IPv4", () => {
    expect(normaliseIp("::ffff:198.51.100.7")).toBe("198.51.100.7");
  });

  it.each([["::ffff:c633:6407"], ["0:0:0:0:0:ffff:198.51.100.7"]])("reads the mapped form %s as IPv4, not one shared /64", (ip) => {
    expect(normaliseIp(ip)).toBe("198.51.100.7");
  });

  it.each([[""], ["garbage"], ["256.1.1.1"], ["01.2.3.4"], ["1.2.3.4:80"], ["[::1]"], ["fe80::1%eth0"], ["2001:db8::/64"], ["a".repeat(10_000)], ["1.2.3.4\n"]])(
    "gives unknown for %j",
    (ip) => {
      expect(normaliseIp(ip)).toBe("unknown");
    },
  );
});

describe("startup warning", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["warns in production without a header", { NODE_ENV: "production" }, 1],
    ["treats a blank header as none", { NODE_ENV: "production", CLIENT_IP_HEADER: "  " }, 1],
    ["is quiet with a header", { NODE_ENV: "production", CLIENT_IP_HEADER: "x-client-ip" }, 0],
    ["is quiet on Vercel", { NODE_ENV: "production", VERCEL: "1" }, 0],
    ["is quiet in development", { NODE_ENV: "development" }, 0],
  ])("%s", (_name, env, times) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const log = vi.spyOn(logging, "log").mockImplementation(() => {});
    warnAboutSharedLimits();
    expect(log).toHaveBeenCalledTimes(times);
    if (times > 0) expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("CLIENT_IP_HEADER"));
  });
});
