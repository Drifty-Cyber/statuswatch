import { describe, expect, it } from "vitest";
import { headersFor } from "./security-headers";

describe("security headers", () => {
  it.each(["/", "/login", "/app/acme", "/app/acme/monitors/1", "/statusx"])("forbids framing %s", (path) => {
    const h = headersFor(path);
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("lets status pages be embedded but keeps the base policy", () => {
    const h = headersFor("/status/acme");
    expect(h["X-Frame-Options"]).toBeUndefined();
    expect(h["Content-Security-Policy"]).toBe("object-src 'none'; base-uri 'self'; form-action 'self'");
    expect(h["Strict-Transport-Security"]).toContain("max-age=");
  });

  it("restricts form targets and plugins everywhere", () => {
    for (const path of ["/login", "/status/acme"]) {
      const csp = headersFor(path)["Content-Security-Policy"];
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("object-src 'none'");
    }
  });
});
