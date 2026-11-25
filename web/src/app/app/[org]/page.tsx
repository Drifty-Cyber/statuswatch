import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, Empty, StatusDot } from "@/components/ui";
import { load } from "@/lib/api";
import { formatDateTime, formatMs, formatUptime } from "@/lib/format";
import { apiPath, isSlug } from "@/lib/paths";
import type { Dashboard } from "@/lib/types";

export default async function DashboardPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();

  const data = await load<Dashboard>(apiPath("orgs", org, "dashboard"), `/app/${org}`);
  if (!data) notFound();

  const tiles = [
    ["Up", data.counts.up, "text-up"],
    ["Down", data.counts.down, "text-down"],
    ["Pending", data.counts.pending, "text-muted"],
    ["Paused", data.counts.paused, "text-muted"],
    ["Uptime 24h", formatUptime(data.uptime_24h), ""],
    ["Checks 24h", data.checks_24h.toLocaleString("en-GB"), ""],
  ] as const;

  return (
    <>
      <h1 className="text-2xl font-semibold">Dashboard</h1>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {tiles.map(([label, value, color]) => (
          <div key={label} className="rounded-lg border border-border bg-card p-4">
            <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
            <div className={`mt-1 text-2xl font-semibold ${color}`}>{value}</div>
          </div>
        ))}
      </div>

      {data.open_incidents.length > 0 ? (
        <Card title="Open incidents">
          <ul className="flex flex-col gap-2">
            {data.open_incidents.map((i) => (
              <li key={i.id}>
                <Link href={`/app/${org}/incidents/${i.id}`} className="text-down hover:underline">
                  {i.title}
                </Link>{" "}
                <span className="text-sm text-muted">since {formatDateTime(i.started_at)}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <Card title="Monitors" action={<Link href={`/app/${org}/monitors/new`} className="text-sm underline">Add monitor</Link>}>
        {data.monitors.length === 0 ? (
          <Empty>No monitors yet. Add one to start checking.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase text-muted">
                <tr>
                  <th className="py-2 pr-4">Name</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Uptime 24h</th>
                  <th className="py-2 pr-4">Uptime 30d</th>
                  <th className="py-2 pr-4">Avg response</th>
                  <th className="py-2">Last check</th>
                </tr>
              </thead>
              <tbody>
                {data.monitors.map((m) => (
                  <tr key={m.id} className="border-t border-border">
                    <td className="py-2 pr-4">
                      <Link href={`/app/${org}/monitors/${m.id}`} className="font-medium hover:underline">
                        {m.name}
                      </Link>
                      <span className="ml-2 text-xs uppercase text-muted">{m.type}</span>
                    </td>
                    <td className="py-2 pr-4">
                      <StatusDot status={m.status} flapping={m.is_flapping} />
                    </td>
                    <td className="py-2 pr-4">{formatUptime(m.uptime_24h)}</td>
                    <td className="py-2 pr-4">{formatUptime(m.uptime_30d)}</td>
                    <td className="py-2 pr-4">{formatMs(m.avg_ms_24h)}</td>
                    <td className="py-2 text-muted">{formatDateTime(m.last_checked_at) || "never"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
