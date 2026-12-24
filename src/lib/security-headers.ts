/*
 * Response headers for every page. Kept here (not inline in next.config.ts) so they are unit-tested.
 *
 * The CSP covers what needs no per-request nonce: no plugins, no <base> hijacking, forms may only
 * post back to this origin, and the dashboard can never be framed. Public status pages may be embedded.
 */

type Header = { key: string; value: string };
type HeaderRule = { source: string; headers: Header[] };

const BASE_CSP = "object-src 'none'; base-uri 'self'; form-action 'self'";

export const securityHeaders: HeaderRule[] = [
  {
    source: "/((?!api/).*)",
    headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
    ],
  },
  {
    // API responses set their own, stricter policy (server/respond.ts).
    source: "/((?!status/|api/).*)",
    headers: [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Content-Security-Policy", value: `${BASE_CSP}; frame-ancestors 'none'` },
    ],
  },
  {
    source: "/status/:path*",
    headers: [{ key: "Content-Security-Policy", value: BASE_CSP }],
  },
];

/** The headers a path receives, mimicking Next's matching for the patterns above. */
export function headersFor(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of securityHeaders) {
    const pattern =
      rule.source === "/status/:path*" ? /^\/status\/.*$/ : new RegExp(`^${rule.source}$`);
    if (pattern.test(path)) {
      for (const h of rule.headers) out[h.key] = h.value;
    }
  }
  return out;
}
