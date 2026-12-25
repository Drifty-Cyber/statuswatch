import type { ReactNode } from "react";
import { buildChart, type SeriesPoint } from "@/lib/chart";
import { formatUptime, statusDotClass, statusLabel, uptimeBarClass, type ComponentStatus, type MonitorStatus } from "@/lib/format";

export const inputClass = "w-full rounded-md border border-border bg-card px-3 py-2 text-sm";
export const labelClass = "flex flex-col gap-1 text-sm font-medium";
export const secondaryButton = "rounded-md border border-border px-3 py-1.5 text-sm disabled:opacity-60";
export const dangerButton = "rounded-md border border-down px-3 py-1.5 text-sm text-down disabled:opacity-60";

export function Card({ title, children, action }: { title?: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card p-5">
      {title || action ? (
        <div className="mb-4 flex items-center justify-between gap-3">
          {title ? <h2 className="text-base font-semibold">{title}</h2> : <span />}
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function StatusDot({ status, flapping = false }: { status: MonitorStatus | ComponentStatus; flapping?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-full ${statusDotClass(status)}`} />
      <span>{statusLabel(status)}</span>
      {flapping ? <span className="rounded bg-warn px-1.5 py-0.5 text-xs text-white">flapping</span> : null}
    </span>
  );
}

export function UptimeBars({ days }: { days: { date: string; uptime: number | null }[] }) {
  return (
    <div className="flex h-8 items-end gap-px" role="img" aria-label="Daily uptime for the last 90 days">
      {days.map((d) => (
        <span key={d.date} title={`${d.date}: ${formatUptime(d.uptime)}`} className={`h-full flex-1 rounded-sm ${uptimeBarClass(d.uptime)}`} />
      ))}
    </div>
  );
}

export function ResponseChart({ points }: { points: SeriesPoint[] }) {
  const width = 600;
  const height = 140;
  const { line, failures, maxMs } = buildChart(points, width, height);

  if (!line && failures.length === 0) {
    return <p className="text-sm text-muted">No checks in this range yet.</p>;
  }

  return (
    <figure>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-40 w-full" preserveAspectRatio="none" role="img" aria-label="Response time chart">
        {failures.map((f, i) => (
          <rect key={i} x={f.x} y={0} width={f.width} height={height} className="fill-down/20" />
        ))}
        <path d={line} fill="none" strokeWidth={2} vectorEffect="non-scaling-stroke" className="stroke-maint" />
      </svg>
      <figcaption className="mt-1 flex justify-between text-xs text-muted">
        <span>Average response time (peak {maxMs} ms)</span>
        <span>Red bands: failed checks</span>
      </figcaption>
    </figure>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}
