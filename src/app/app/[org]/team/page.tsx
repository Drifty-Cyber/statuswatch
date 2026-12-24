import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { Card, dangerButton, inputClass, labelClass } from "@/components/ui";
import { load } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { apiPath, isSlug } from "@/lib/paths";
import type { Organization, Team } from "@/lib/types";
import { inviteMember, removeMember } from "../actions";

export default async function TeamPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();
  const next = `/app/${org}/team`;

  const [team, organization] = await Promise.all([load<Team>(apiPath("orgs", org, "members"), next), load<Organization>(apiPath("orgs", org), next)]);
  if (!team || !organization) notFound();
  const isOwner = organization.role === "owner";

  return (
    <>
      <h1 className="text-2xl font-semibold">Team</h1>

      <Card title="Members">
        <ul className="flex flex-col divide-y divide-border">
          {team.members.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div>
                <div className="font-medium">{m.name}</div>
                <div className="text-sm text-muted">
                  {m.email} / {m.role}
                </div>
              </div>
              {isOwner ? (
                <ActionForm action={removeMember.bind(null, org, String(m.id))} submitLabel="Remove" buttonClassName={dangerButton} confirm={`Remove ${m.email}?`} />
              ) : null}
            </li>
          ))}
        </ul>
      </Card>

      {isOwner ? (
        <Card title="Invite someone">
          {team.invitations.length > 0 ? (
            <ul className="mb-4 text-sm text-muted">
              {team.invitations.map((i) => (
                <li key={i.id}>
                  {i.email} ({i.role}), pending until {formatDateTime(i.expires_at)}
                </li>
              ))}
            </ul>
          ) : null}
          <ActionForm action={inviteMember.bind(null, org)} submitLabel="Create invitation">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className={labelClass}>
                Email
                <input name="email" type="email" required maxLength={254} className={inputClass} />
              </label>
              <label className={labelClass}>
                Role
                <select name="role" defaultValue="member" className={inputClass}>
                  <option value="member">Member (read only)</option>
                  <option value="admin">Admin (manage monitors and incidents)</option>
                </select>
              </label>
            </div>
          </ActionForm>
        </Card>
      ) : null}
    </>
  );
}
