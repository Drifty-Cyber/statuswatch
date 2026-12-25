import Link from "next/link";
import { redirect } from "next/navigation";
import { load } from "@/lib/api";
import { requireSession } from "@/lib/session";
import type { Me } from "@/lib/types";

export default async function AppHome() {
  await requireSession("/app");
  const me = await load<Me>("/me");

  if (me && me.organizations.length === 1) {
    redirect(`/app/${encodeURIComponent(me.organizations[0].slug)}`);
  }

  return (
    <main className="mx-auto w-full max-w-xl px-6 py-16">
      <h1 className="mb-6 text-2xl font-semibold">Your organisations</h1>
      {me && me.organizations.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {me.organizations.map((org) => (
            <li key={org.slug}>
              <Link href={`/app/${encodeURIComponent(org.slug)}`} className="block rounded-md border border-border bg-card px-4 py-3 hover:border-foreground">
                {org.name} <span className="text-sm text-muted">({org.role})</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted">You are not a member of any organisation yet. Ask for an invitation link.</p>
      )}
    </main>
  );
}
