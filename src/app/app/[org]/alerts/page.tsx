import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, Empty, dangerButton, inputClass, labelClass, secondaryButton } from "@/components/ui";
import { load } from "@/lib/api";
import { apiPath, isSlug } from "@/lib/paths";
import type { AlertChannel } from "@/lib/types";
import { channelCommand, createChannel } from "../actions";

export default async function AlertsPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();

  const channels = await load<AlertChannel[]>(apiPath("orgs", org, "alert-channels"), `/app/${org}/alerts`);
  const command = (id: number, c: "test" | "enable" | "disable" | "delete") => channelCommand.bind(null, org, String(id), c);

  return (
    <>
      <h1 className="text-2xl font-semibold">Alert channels</h1>
      <p className="text-sm text-muted">
        Alerts are sent when an incident opens or resolves, and once when a monitor starts flapping. Until email and Slack
        delivery are configured on the server, alerts are only written to its log.
      </p>

      <Card title="Channels">
        {!channels || channels.length === 0 ? (
          <Empty>No channels yet. Nobody will be alerted.</Empty>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {channels.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <div className="font-medium">
                    {c.name} <span className="text-xs uppercase text-muted">{c.type}</span>
                    {c.enabled ? null : <span className="ml-2 text-xs text-warn">disabled</span>}
                  </div>
                  <div className="text-sm text-muted">{c.target}</div>
                </div>
                <div className="flex gap-2">
                  <ActionForm action={command(c.id, "test")} submitLabel="Send test" buttonClassName={secondaryButton} />
                  <ActionForm action={command(c.id, c.enabled ? "disable" : "enable")} submitLabel={c.enabled ? "Disable" : "Enable"} buttonClassName={secondaryButton} />
                  <ActionForm action={command(c.id, "delete")} submitLabel="Delete" buttonClassName={dangerButton} confirm="Delete this channel?" />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Add a channel">
        <ActionForm action={createChannel.bind(null, org)} submitLabel="Add channel">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>
              Name
              <input name="name" required maxLength={120} className={inputClass} />
            </label>
            <label className={labelClass}>
              Type
              <select name="type" defaultValue="email" className={inputClass}>
                <option value="email">Email</option>
                <option value="slack">Slack webhook</option>
              </select>
            </label>
            <label className={labelClass}>
              Email address (email)
              <input name="email" type="email" maxLength={254} className={inputClass} />
            </label>
            <label className={labelClass}>
              Webhook URL (Slack)
              <input name="webhook_url" type="url" maxLength={300} placeholder="https://hooks.slack.com/services/..." className={inputClass} autoComplete="off" />
            </label>
          </div>
        </ActionForm>
      </Card>
    </>
  );
}
