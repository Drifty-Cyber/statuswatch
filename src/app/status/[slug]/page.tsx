import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { UptimeBars, StatusDot } from "@/components/ui";
import { api } from "@/lib/api";
import { formatDateTime, formatUptime, overallLabel } from "@/lib/format";
import { apiPath, isSlug } from "@/lib/paths";
import type { PublicIncident, StatusPage } from "@/lib/types";

// Shared by the page and its metadata, so one visit is one lookup.
const getStatusPage = cache(async (slug: string): Promise<StatusPage | null> => {
  if (!isSlug(slug)) return null;
  const result = await api<{ data: StatusPage }>(apiPath("status", slug), { auth: false });
  if (result.ok) return result.data.data;
  if (result.error.status === 404) return null;
  if (result.error.status === 429) redirect(`/status/${slug}/busy`);
  throw new Error(`Status API returned ${result.error.status}`);
});

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const page = await getStatusPage((await params).slug);
  return { title: page ? `${page.title} status` : "Status page" };
}

function IncidentBlock({ incident }: { incident: PublicIncident }) {
  return (
    <article className="rounded-lg border border-border bg-card p-4">
      <h3 className="font-medium">{incident.title}</h3>
      <p className="text-xs text-muted">
        {formatDateTime(incident.started_at)}
        {incident.resolved_at ? ` to ${formatDateTime(incident.resolved_at)}` : ""}
      </p>
      <ol className="mt-3 flex flex-col gap-2">
        {incident.updates.map((u, i) => (
          <li key={i} className="text-sm">
            <span className="font-medium capitalize">{u.status}</span>: <span className="whitespace-pre-wrap">{u.message}</span>{" "}
            <span className="text-xs text-muted">{formatDateTime(u.created_at)}</span>
          </li>
        ))}
      </ol>
    </article>
  );
}

export default async function PublicStatusPage({ params }: { params: Promise<{ slug: string }> }) {
  const page = await getStatusPage((await params).slug);
  if (!page) notFound();

  const overall = overallLabel(page.overall);
  // Operator-set plain text (for example: the free demo sleeps, so checks pause). Rendered escaped.
  const notice = (process.env.STATUS_PAGE_NOTICE ?? "").trim().slice(0, 500);

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-6 py-12">
      <h1 className="text-3xl font-semibold">{page.title}</h1>

      {notice ? <p className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">{notice}</p> : null}

      <div className={`rounded-lg px-5 py-4 text-lg font-medium text-white ${overall.className}`}>{overall.text}</div>

      {page.active_incidents.length > 0 ? (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">Current incidents</h2>
          {page.active_incidents.map((i) => (
            <IncidentBlock key={i.id} incident={i} />
          ))}
        </section>
      ) : null}

      {page.maintenance.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Maintenance</h2>
          {page.maintenance.map((m, i) => (
            <div key={i} className="rounded-lg border border-maint bg-card p-4 text-sm">
              <div className="font-medium">
                {m.title} {m.in_progress ? <span className="text-maint">(in progress)</span> : null}
              </div>
              <div className="text-muted">
                {formatDateTime(m.starts_at)} to {formatDateTime(m.ends_at)}
              </div>
              {m.description ? <p className="mt-1 whitespace-pre-wrap">{m.description}</p> : null}
            </div>
          ))}
        </section>
      ) : null}

      <section className="flex flex-col gap-5 rounded-lg border border-border bg-card p-5">
        {page.components.length === 0 ? <p className="text-sm text-muted">No public components.</p> : null}
        {page.components.map((c) => (
          <div key={c.id} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">{c.name}</span>
              <span className="text-sm">
                <StatusDot status={c.status} />
              </span>
            </div>
            <UptimeBars days={c.days} />
            <div className="flex justify-between text-xs text-muted">
              <span>90 days ago</span>
              <span>{formatUptime(c.uptime_90d)} uptime</span>
              <span>Today</span>
            </div>
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Past incidents (14 days)</h2>
        {page.recent_incidents.length === 0 ? (
          <p className="text-sm text-muted">No incidents reported.</p>
        ) : (
          page.recent_incidents.map((i) => <IncidentBlock key={i.id} incident={i} />)
        )}
      </section>

      <footer className="text-xs text-muted">Updated {formatDateTime(page.generated_at)}. Powered by Statuswatch.</footer>
    </main>
  );
}
