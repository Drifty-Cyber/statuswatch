import { describe, expect, it } from "vitest";
import { buildChart, type SeriesPoint } from "./chart";

const point = (avg: number | null, failures = 0): SeriesPoint => ({ t: "2026-01-01T00:00:00Z", avg_ms: avg, max_ms: avg, checks: 1, failures });

describe("buildChart", () => {
  it("returns nothing for an empty series", () => {
    expect(buildChart([], 100, 50)).toEqual({ line: "", failures: [], maxMs: 0 });
  });

  it("scales to the slowest bucket", () => {
    const { line, maxMs } = buildChart([point(100), point(200)], 100, 50);
    expect(maxMs).toBe(200);
    expect(line).toBe("M0,25 L100,0");
  });

  it("breaks the line over gaps instead of drawing zero", () => {
    const { line } = buildChart([point(100), point(null), point(100)], 100, 50);
    expect(line).toBe("M0,0 M100,0");
  });

  it("marks buckets with failures", () => {
    const { failures } = buildChart([point(100), point(100, 2)], 100, 50);
    expect(failures).toHaveLength(1);
    expect(failures[0].x).toBe(75);
  });
});
