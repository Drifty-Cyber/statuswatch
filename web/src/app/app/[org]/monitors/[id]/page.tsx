import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { MonitorFields } from "@/components/monitor-fields";
import { Card, ResponseChart, StatusDot, dangerButton, secondaryButton } from "@/components/ui";
import { load } from "@/lib/api";
import type { SeriesPoint } from "@/lib/chart";
import { formatDateTime, formatMs, formatUptime } from "@/lib/format";
import { apiPath, isId, isSlug } from "@/lib/paths";
import type { Monitor } from "@/lib/types";
import { config } from "@/server/config";
import { monitorCommand, updateMonitor } from "../../actions";

const RANGES = ["24h", "7d", "30d"] as const;

export default async function MonitorPage({
  params,
  searchParams,
}: {
  params: Promise<{ org: string; id: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { org, id } = await params;
  if (!isSlug(org) || !isId(id)) notFound();

  const requested = (await searchParams).range;
  const range = RANGES.find((r) => r === requested) ?? "24h";
  const next = `/app/${org}/monitors/${id}`;

  const [monitor, series] = await Promise.all([
    load<Monitor>(apiPath("orgs", org, "monitors", id), next),
    load<SeriesPoint[]>(`${apiPath("orgs", org, "monitors", id, "results")}?range=${range}`, next),
  ]);
  if (!monitor) notFound();

  const command = (c: "pause" | "resume" | "check" | "delete") => monitorCommand.bind(null, org, id, c);

  return (
    <>
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-2xl font-semibold">{monitor.name}</h1>
        <StatusDot status={monitor.status} flapping={monitor.is_flapping} />
      </div>
      <p className="break-all text-sm text-muted">
        {monitor.type.toUpperCase()} {monitor.type === "tcp" ? `${monitor.host}:${monitor.port}` : monitor.url} every {monitor.interval_seconds}s
      </p>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[
          ["Uptime 24h", formatUptime(monitor.uptime?.["24h"])],
          ["Uptime 7d", formatUptime(monitor.uptime?.["7d"])],
          ["Uptime 30d", formatUptime(monitor.uptime?.["30d"])],
          ["Last response", formatMs(monitor.last_response_ms)],
          ["Last check", formatDateTime(monitor.last_checked_at) || "never"],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
            <div className="mt-1 font-semibold">{value}</div>
          </div>
        ))}
      </div>

      {monitor.last_error ? <p className="rounded-md border border-down p-3 text-sm text-down">Last error: {monitor.last_error}</p> : null}

      <Card
        title="Response time"
        action={
          <div className="flex gap-3 text-sm">
            {RANGES.map((r) => (
              <Link key={r} href={`?range=${r}`} className={r === range ? "font-semibold underline" : "text-muted hover:underline"}>
                {r}
              </Link>
            ))}
          </div>
        }
      >
        <ResponseChart points={series ?? []} />
      </Card>

      <Card title="Actions">
        <div className="flex flex-wrap gap-3">
          <ActionForm action={command("check")} submitLabel="Check now" buttonClassName={secondaryButton} />
          {monitor.is_paused ? (
            <ActionForm action={command("resume")} submitLabel="Resume" buttonClassName={secondaryButton} />
          ) : (
            <ActionForm action={command("pause")} submitLabel="Pause" buttonClassName={secondaryButton} />
          )}
          <ActionForm action={command("delete")} submitLabel="Delete monitor" buttonClassName={dangerButton} confirm="Delete this monitor and all of its history?" />
        </div>
      </Card>

      <Card title="Settings">
        <ActionForm action={updateMonitor.bind(null, org, id)} submitLabel="Save changes" className="flex flex-col gap-5">
          <MonitorFields monitor={monitor} intervals={config().allowedIntervals} />
        </ActionForm>
      </Card>
    </>
  );
}
