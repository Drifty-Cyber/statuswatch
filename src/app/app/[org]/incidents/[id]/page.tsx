import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, inputClass, labelClass } from "@/components/ui";
import { load } from "@/lib/api";
import { formatDateTime, formatDuration } from "@/lib/format";
import { apiPath, isId, isSlug } from "@/lib/paths";
import type { Incident } from "@/lib/types";
import { addIncidentUpdate } from "../../actions";

export default async function IncidentPage({ params }: { params: Promise<{ org: string; id: string }> }) {
  const { org, id } = await params;
  if (!isSlug(org) || !isId(id)) notFound();

  const incident = await load<Incident>(apiPath("orgs", org, "incidents", id), `/app/${org}/incidents/${id}`);
  if (!incident) notFound();

  return (
    <>
      <div>
        <h1 className="text-2xl font-semibold">{incident.title}</h1>
        <p className="text-sm text-muted">
          {incident.source === "auto" ? "Opened automatically" : "Declared manually"}
          {incident.monitor ? ` for ${incident.monitor.name}` : ""}, impact {incident.impact}, started {formatDateTime(incident.started_at)}
          {incident.resolved_at ? `, resolved after ${formatDuration(incident.duration_seconds)}` : ""}.
        </p>
      </div>

      <Card title="Timeline">
        <ol className="flex flex-col gap-4 border-l border-border pl-4">
          {incident.updates?.map((u, index) => (
            <li key={u.id ?? index}>
              <div className="text-xs uppercase text-muted">
                {u.status}
                {u.kind && u.kind !== "update" ? ` / ${u.kind}` : ""} / {formatDateTime(u.created_at)}
              </div>
              <p className="whitespace-pre-wrap text-sm">{u.message}</p>
            </li>
          ))}
        </ol>
      </Card>

      {incident.resolved_at ? null : (
        <Card title="Post an update">
          <ActionForm action={addIncidentUpdate.bind(null, org, id)} submitLabel="Post update">
            <label className={labelClass}>
              Status
              <select name="status" defaultValue={incident.status} className={inputClass}>
                <option value="investigating">Investigating</option>
                <option value="identified">Identified</option>
                <option value="monitoring">Monitoring</option>
                <option value="resolved">Resolved</option>
              </select>
            </label>
            <label className={labelClass}>
              Message
              <textarea name="message" required maxLength={5000} rows={3} className={inputClass} />
            </label>
          </ActionForm>
        </Card>
      )}
    </>
  );
}
