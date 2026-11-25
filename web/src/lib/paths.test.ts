import { describe, expect, it } from "vitest";
import { apiPath, isId, isSlug, safeNextPath, utcInputToIso } from "./paths";

describe("safeNextPath", () => {
  it("keeps same-site relative paths", () => {
    expect(safeNextPath("/app/acme/monitors/3")).toBe("/app/acme/monitors/3");
  });

  it.each(["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "", null, 42, "/app\n/x", `/${"a".repeat(400)}`])(
    "falls back for %s",
    (value) => {
      expect(safeNextPath(value)).toBe("/app");
    },
  );
});

describe("apiPath", () => {
  it("encodes every segment so input cannot change the endpoint", () => {
    expect(apiPath("orgs", "../admin", "monitors", "1?x=2")).toBe("/orgs/..%2Fadmin/monitors/1%3Fx%3D2");
  });
});

describe("validators", () => {
  it("accepts only real slugs and ids", () => {
    expect(isSlug("acme-cloud")).toBe(true);
    expect(isSlug("Acme")).toBe(false);
    expect(isSlug("a/b")).toBe(false);
    expect(isId("42")).toBe(true);
    expect(isId("042")).toBe(false);
    expect(isId("1e3")).toBe(false);
    expect(isId("-1")).toBe(false);
  });
});

describe("utcInputToIso", () => {
  it("treats datetime-local input as UTC", () => {
    expect(utcInputToIso("2026-05-01T09:30")).toBe("2026-05-01T09:30:00.000Z");
  });

  it("rejects malformed input", () => {
    expect(utcInputToIso("2026-13-45T99:99")).toBeNull();
    expect(utcInputToIso("tomorrow")).toBeNull();
    expect(utcInputToIso(undefined)).toBeNull();
  });
});
