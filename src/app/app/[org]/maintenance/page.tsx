import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, Empty, dangerButton, inputClass, labelClass } from "@/components/ui";
import { load } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { apiPath, isSlug } from "@/lib/paths";
import type { Dashboard, MaintenanceWindow } from "@/lib/types";
import { createMaintenance, deleteMaintenance } from "../actions";

export default async function MaintenancePage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();
  const next = `/app/${org}/maintenance`;

  const [windows, dashboard] = await Promise.all([
    load<MaintenanceWindow[]>(apiPath("orgs", org, "maintenance"), next),
    load<Dashboard>(apiPath("orgs", org, "dashboard"), next),
  ]);

  return (
    <>
      <h1 className="text-2xl font-semibold">Maintenance windows</h1>
      <p className="text-sm text-muted">Checks keep running during a window, but they never open incidents or send alerts.</p>

      <Card title="Scheduled and recent">
        {!windows || windows.length === 0 ? (
          <Empty>No maintenance windows.</Empty>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {windows.map((w) => (
              <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <div className="font-medium">
                    {w.title} <span className="text-xs uppercase text-muted">{w.state.replace("_", " ")}</span>
                  </div>
                  <div className="text-sm text-muted">
                    {formatDateTime(w.starts_at)} to {formatDateTime(w.ends_at)}: {w.monitors.map((m) => m.name).join(", ")}
                  </div>
                </div>
                <ActionForm action={deleteMaintenance.bind(null, org, String(w.id))} submitLabel="Delete" buttonClassName={dangerButton} confirm="Delete this window?" />
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Schedule maintenance">
        <ActionForm action={createMaintenance.bind(null, org)} submitLabel="Schedule">
          <label className={labelClass}>
            Title
            <input name="title" required minLength={3} maxLength={160} className={inputClass} />
          </label>
          <label className={labelClass}>
            Description (shown on the status page)
            <textarea name="description" maxLength={2000} rows={2} className={inputClass} />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>
              Starts (UTC)
              <input name="starts_at" type="datetime-local" required className={inputClass} />
            </label>
            <label className={labelClass}>
              Ends (UTC)
              <input name="ends_at" type="datetime-local" required className={inputClass} />
            </label>
          </div>
          <fieldset className="flex flex-col gap-1 text-sm">
            <legend className="mb-1 font-medium">Monitors</legend>
            {dashboard?.monitors.map((m) => (
              <label key={m.id} className="flex items-center gap-2">
                <input type="checkbox" name="monitor_ids" value={m.id} /> {m.name}
              </label>
            ))}
          </fieldset>
        </ActionForm>
      </Card>
    </>
  );
}
