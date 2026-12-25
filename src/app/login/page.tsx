import type { Metadata } from "next";
import Link from "next/link";
import { signIn } from "@/app/auth-actions";
import { ActionForm } from "@/components/action-form";
import { inputClass, labelClass } from "@/components/ui";
import { safeNextPath } from "@/lib/paths";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = safeNextPath((await searchParams).next);

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-6 py-16">
      <h1 className="text-2xl font-semibold">Sign in to Statuswatch</h1>
      <ActionForm action={signIn} submitLabel="Sign in">
        <input type="hidden" name="next" value={next} />
        <label className={labelClass}>
          Email
          <input name="email" type="email" autoComplete="email" required maxLength={254} className={inputClass} />
        </label>
        <label className={labelClass}>
          Password
          <input name="password" type="password" autoComplete="current-password" required maxLength={128} className={inputClass} />
        </label>
      </ActionForm>
      <p className="text-sm text-muted">
        New here?{" "}
        <Link href="/register" className="underline">
          Create an organisation
        </Link>
      </p>
    </main>
  );
}
