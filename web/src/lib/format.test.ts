import { describe, expect, it } from "vitest";
import { formatDateTime, formatDuration, formatUptime, overallLabel, uptimeBarClass } from "./format";

describe("formatUptime", () => {
  it("never rounds an outage up to 100%", () => {
    expect(formatUptime(99.996)).toBe("99.99%");
    expect(formatUptime(100)).toBe("100%");
    expect(formatUptime(null)).toBe("No data");
  });
});

describe("uptimeBarClass", () => {
  it.each([
    [null, "bg-nodata"],
    [100, "bg-up"],
    [99.95, "bg-up"],
    [99.5, "bg-warn"],
    [97, "bg-down"],
  ])("%s -> %s", (uptime, expected) => {
    expect(uptimeBarClass(uptime)).toBe(expected);
  });
});

describe("formatDuration", () => {
  it("formats seconds into short human durations", () => {
    expect(formatDuration(42)).toBe("42s");
    expect(formatDuration(600)).toBe("10m");
    expect(formatDuration(3 * 3600 + 120)).toBe("3h 2m");
    expect(formatDuration(26 * 3600)).toBe("1d 2h");
    expect(formatDuration(-1)).toBe("");
  });
});

describe("formatDateTime", () => {
  it("shows UTC and tolerates bad input", () => {
    expect(formatDateTime("2026-05-01T09:30:00Z")).toBe("2026-05-01 09:30 UTC");
    expect(formatDateTime("nope")).toBe("");
  });
});

describe("overallLabel", () => {
  it("maps every overall state", () => {
    expect(overallLabel("operational").text).toBe("All systems operational");
    expect(overallLabel("major_outage").className).toBe("bg-down");
  });
});
