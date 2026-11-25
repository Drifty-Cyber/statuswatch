import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, Empty, inputClass, labelClass } from "@/components/ui";
import { load } from "@/lib/api";
import { formatDateTime, formatDuration } from "@/lib/format";
import { apiPath, isSlug } from "@/lib/paths";
import type { Dashboard, Incident } from "@/lib/types";
import { createIncident } from "../actions";

export default async function IncidentsPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();
  const next = `/app/${org}/incidents`;

  const [incidents, dashboard] = await Promise.all([
    load<Incident[]>(apiPath("orgs", org, "incidents"), next),
    load<Dashboard>(apiPath("orgs", org, "dashboard"), next),
  ]);

  return (
    <>
      <h1 className="text-2xl font-semibold">Incidents</h1>

      <Card title="History">
        {!incidents || incidents.length === 0 ? (
          <Empty>No incidents. Long may it last.</Empty>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {incidents.map((i) => (
              <li key={i.id} className="flex flex-wrap items-baseline justify-between gap-2 py-3">
                <div>
                  <Link href={`/app/${org}/incidents/${i.id}`} className={`font-medium hover:underline ${i.resolved_at ? "" : "text-down"}`}>
                    {i.title}
                  </Link>
                  <span className="ml-2 text-xs uppercase text-muted">
                    {i.source} / {i.impact} / {i.status}
                  </span>
                </div>
                <span className="text-sm text-muted">
                  {formatDateTime(i.started_at)} ({i.resolved_at ? `lasted ${formatDuration(i.duration_seconds)}` : "ongoing"})
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Declare an incident">
        <ActionForm action={createIncident.bind(null, org)} submitLabel="Declare incident">
          <label className={labelClass}>
            Title
            <input name="title" required minLength={3} maxLength={160} className={inputClass} />
          </label>
          <label className={labelClass}>
            First update
            <textarea name="message" required maxLength={5000} rows={3} className={inputClass} />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>
              Impact
              <select name="impact" defaultValue="minor" className={inputClass}>
                <option value="none">None</option>
                <option value="minor">Minor</option>
                <option value="major">Major</option>
                <option value="critical">Critical</option>
              </select>
            </label>
            <label className={labelClass}>
              Affected monitor
              <select name="monitor_id" defaultValue="" className={inputClass}>
                <option value="">None</option>
                {dashboard?.monitors.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="is_public" defaultChecked /> Show on the public status page
          </label>
        </ActionForm>
      </Card>
    </>
  );
}
