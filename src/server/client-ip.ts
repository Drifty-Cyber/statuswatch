import "server-only";
import { isIP } from "node:net";
import { log } from "./log";

/**
 * The visitor's address for per-IP limits. Only a header the platform is known to overwrite is
 * believed: anyone can send X-Forwarded-For. On Vercel that is x-vercel-forwarded-for. Behind
 * your own proxy, name the header it sets in CLIENT_IP_HEADER. Otherwise every visitor shares one
 * "unknown" bucket, which is stricter than trusting a forged address.
 */
export function clientIpFrom(headers: { get(name: string): string | null }): string {
  const header = process.env.VERCEL ? "x-vercel-forwarded-for" : (process.env.CLIENT_IP_HEADER ?? "").trim();
  if (!header) return "unknown";
  // The entry nearest to us was added by the trusted proxy; earlier ones came from the client.
  const ip = headers.get(header)?.split(",").at(-1)?.trim() ?? "";
  return normaliseIp(ip);
}

/** Whether per-IP limits have an address to work with; see clientIpFrom. */
export function limitsAreShared(): boolean {
  return !process.env.VERCEL && (process.env.CLIENT_IP_HEADER ?? "").trim() === "";
}

/** Safe, but one busy visitor can then use up everybody's allowance, so production says it at startup. */
export function warnAboutSharedLimits(): void {
  if (process.env.NODE_ENV !== "production" || !limitsAreShared()) return;
  log(
    "warn",
    "CLIENT_IP_HEADER is not set: all visitors share one rate limit (20 sign-ins and 120 status page views a minute in total). " +
      "Put the app behind a proxy that overwrites a header with the visitor's address, and name that header in CLIENT_IP_HEADER.",
  );
}

/** IPv6 users control a whole /64, so limits apply to the /64. */
export function normaliseIp(ip: string): string {
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || ip.includes("%")) return "unknown";
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  // However it was written, an IPv4-mapped address ends up as ::ffff:hhhh:hhhh.
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (hex) return hex.slice(1).flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join(".");
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = canonical.includes("::") ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).join(":")}::/64`;
}
