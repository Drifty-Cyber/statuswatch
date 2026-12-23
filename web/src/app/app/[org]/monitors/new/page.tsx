import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { MonitorFields } from "@/components/monitor-fields";
import { Card } from "@/components/ui";
import { isSlug } from "@/lib/paths";
import { config } from "@/server/config";
import { createMonitor } from "../../actions";

export default async function NewMonitorPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();

  return (
    <>
      <h1 className="text-2xl font-semibold">New monitor</h1>
      <Card>
        <ActionForm action={createMonitor.bind(null, org)} submitLabel="Create monitor" className="flex flex-col gap-5">
          <MonitorFields intervals={config().allowedIntervals} />
          <p className="text-xs text-muted">
            Private, loopback, link-local and cloud metadata addresses are refused, including hosts whose DNS points at them.
          </p>
        </ActionForm>
      </Card>
    </>
  );
}
