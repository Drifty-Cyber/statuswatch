export type MonitorStatus = "up" | "down" | "pending" | "paused";
export type ComponentStatus = "up" | "down" | "maintenance" | "unknown";
export type Overall = "operational" | "partial_outage" | "major_outage" | "maintenance";

export function formatUptime(uptime: number | null | undefined): string {
  if (uptime === null || uptime === undefined) return "No data";
  if (uptime >= 100) return "100%";
  // Never round 99.996 up to 100%: that would hide an outage.
  return `${(Math.floor(uptime * 100) / 100).toFixed(2)}%`;
}

/** Tailwind background class for one uptime bar. */
export function uptimeBarClass(uptime: number | null | undefined): string {
  if (uptime === null || uptime === undefined) return "bg-nodata";
  if (uptime >= 99.9) return "bg-up";
  if (uptime >= 99) return "bg-warn";
  return "bg-down";
}

export function statusDotClass(status: MonitorStatus | ComponentStatus): string {
  switch (status) {
    case "up":
      return "bg-up";
    case "down":
      return "bg-down";
    case "maintenance":
      return "bg-maint";
    default:
      return "bg-nodata";
  }
}

export function statusLabel(status: MonitorStatus | ComponentStatus): string {
  return {
    up: "Operational",
    down: "Down",
    pending: "Waiting for first check",
    paused: "Paused",
    maintenance: "Under maintenance",
    unknown: "Unknown",
  }[status];
}

export function overallLabel(overall: Overall): { text: string; className: string } {
  switch (overall) {
    case "operational":
      return { text: "All systems operational", className: "bg-up" };
    case "maintenance":
      return { text: "Scheduled maintenance in progress", className: "bg-maint" };
    case "partial_outage":
      return { text: "Some systems are having problems", className: "bg-warn" };
    case "major_outage":
      return { text: "Major outage", className: "bg-down" };
  }
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function formatMs(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? "n/a" : `${ms} ms`;
}
