export type SeriesPoint = { t: string; avg_ms: number | null; max_ms: number | null; checks: number; failures: number };

export type ChartGeometry = {
  line: string;
  failures: { x: number; width: number }[];
  maxMs: number;
};

/**
 * Turns a response-time series into SVG geometry. Gaps (no data) break the
 * line instead of being drawn as zero, and failing buckets are marked.
 */
export function buildChart(points: SeriesPoint[], width: number, height: number): ChartGeometry {
  if (points.length === 0) {
    return { line: "", failures: [], maxMs: 0 };
  }

  const values = points.map((p) => p.avg_ms).filter((v): v is number => v !== null);
  const maxMs = Math.max(1, ...values);
  const step = points.length > 1 ? width / (points.length - 1) : 0;
  const barWidth = Math.max(1, width / points.length);

  let line = "";
  let penDown = false;
  const failures: { x: number; width: number }[] = [];

  points.forEach((p, i) => {
    const x = round(i * step);
    if (p.avg_ms === null) {
      penDown = false;
    } else {
      const y = round(height - (p.avg_ms / maxMs) * height);
      line += `${penDown ? "L" : "M"}${x},${y} `;
      penDown = true;
    }
    if (p.failures > 0) {
      failures.push({ x: round(Math.max(0, x - barWidth / 2)), width: round(barWidth) });
    }
  });

  return { line: line.trim(), failures, maxMs };
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}
