import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { signOut } from "@/app/auth-actions";
import { load } from "@/lib/api";
import { apiPath, isSlug } from "@/lib/paths";
import { requireSession } from "@/lib/session";
import type { Organization } from "@/lib/types";

export default async function OrgLayout({ children, params }: { children: ReactNode; params: Promise<{ org: string }> }) {
  const { org } = await params;
  if (!isSlug(org)) notFound();
  await requireSession(`/app/${org}`);

  const organization = await load<Organization>(apiPath("orgs", org), `/app/${org}`);
  if (!organization) notFound();

  const base = `/app/${org}`;
  const links = [
    ["Dashboard", base],
    ["New monitor", `${base}/monitors/new`],
    ["Incidents", `${base}/incidents`],
    ["Maintenance", `${base}/maintenance`],
    ["Alerts", `${base}/alerts`],
    ["Team", `${base}/team`],
    ["Settings", `${base}/settings`],
  ];

  return (
    <div className="flex flex-1 flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-6 py-3">
          <Link href="/app" className="font-semibold">
            Statuswatch
          </Link>
          <span className="text-sm text-muted">{organization.name}</span>
          <nav className="flex flex-wrap gap-4 text-sm">
            {links.map(([label, href]) => (
              <Link key={href} href={href} className="hover:underline">
                {label}
              </Link>
            ))}
            <Link href={`/status/${org}`} className="hover:underline" target="_blank">
              Status page
            </Link>
          </nav>
          <form action={signOut} className="ml-auto">
            <button type="submit" className="text-sm text-muted hover:underline">
              Sign out
            </button>
          </form>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-8">{children}</main>
    </div>
  );
}
