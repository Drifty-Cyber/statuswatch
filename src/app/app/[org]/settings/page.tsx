import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, inputClass, labelClass } from "@/components/ui";
import { load } from "@/lib/api";
import { apiPath, isSlug } from "@/lib/paths";
import type { Organization } from "@/lib/types";
import { updateSettings } from "../actions";

export default async function SettingsPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();

  const organization = await load<Organization>(apiPath("orgs", org), `/app/${org}/settings`);
  if (!organization) notFound();

  return (
    <>
      <h1 className="text-2xl font-semibold">Settings</h1>
      <Card title="Organisation and status page">
        <ActionForm action={updateSettings.bind(null, org)} submitLabel="Save">
          <label className={labelClass}>
            Organisation name
            <input name="name" required minLength={2} maxLength={120} defaultValue={organization.name} className={inputClass} />
          </label>
          <label className={labelClass}>
            Status page title
            <input name="status_page_title" maxLength={120} defaultValue={organization.status_page_title ?? ""} className={inputClass} />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="status_page_public" defaultChecked={organization.status_page_public} />
            Publish the status page at /status/{organization.slug}
          </label>
        </ActionForm>
      </Card>
    </>
  );
}
