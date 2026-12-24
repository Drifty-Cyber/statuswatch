import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";
import { SESSION_COOKIE } from "./session";

describe("landing page for signed-in visitors", () => {
  it("is chosen only by a well-formed session cookie, and only for the home page", async () => {
    const rewrites = await nextConfig.rewrites!();
    if (Array.isArray(rewrites)) throw new Error("expected beforeFiles rewrites");
    expect(rewrites.beforeFiles).toHaveLength(1);

    const [rule] = rewrites.beforeFiles!;
    expect(rule).toMatchObject({ source: "/", destination: "/welcome", has: [{ type: "cookie", key: SESSION_COOKIE }] });

    const pattern = new RegExp(`^${rule.has![0].value}$`);
    expect(pattern.test("aB3".repeat(21) + "x")).toBe(true);
    for (const value of ["", "x", "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}/`]) expect(pattern.test(value)).toBe(false);
  });
});
