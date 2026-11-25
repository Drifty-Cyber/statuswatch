import type { Metadata } from "next";
import Link from "next/link";
import { acceptInvitation } from "@/app/auth-actions";
import { ActionForm } from "@/components/action-form";
import { INVITE_TOKEN_PATTERN } from "@/lib/paths";
import { readSession } from "@/lib/session";

export const metadata: Metadata = { title: "Join an organisation", referrer: "no-referrer" };

export default async function InvitePage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const token = (await searchParams).token ?? "";
  const valid = INVITE_TOKEN_PATTERN.test(token);
  const signedIn = Boolean(await readSession());
  const next = encodeURIComponent(`/invite?token=${token}`);

  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-6 py-16">
      <h1 className="text-2xl font-semibold">Join an organisation</h1>
      {!valid ? (
        <p className="text-down">This invitation link is not valid.</p>
      ) : signedIn ? (
        <ActionForm action={acceptInvitation} submitLabel="Accept invitation">
          <input type="hidden" name="token" value={token} />
          <p className="text-sm text-muted">The invitation must be addressed to the email you are signed in with.</p>
        </ActionForm>
      ) : (
        <p className="text-sm">
          <Link href={`/login?next=${next}`} className="underline">
            Sign in
          </Link>{" "}
          with the invited email to accept. No account yet?{" "}
          <Link href="/register" className="underline">
            Create one
          </Link>{" "}
          first, then open this link again.
        </p>
      )}
    </main>
  );
}
