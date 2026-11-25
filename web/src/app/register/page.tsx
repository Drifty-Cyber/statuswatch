import type { Metadata } from "next";
import Link from "next/link";
import { signUp } from "@/app/auth-actions";
import { ActionForm } from "@/components/action-form";
import { inputClass, labelClass } from "@/components/ui";

export const metadata: Metadata = { title: "Create an organisation" };

export default function RegisterPage() {
  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-6 py-16">
      <h1 className="text-2xl font-semibold">Create an organisation</h1>
      <ActionForm action={signUp} submitLabel="Create account">
        <label className={labelClass}>
          Your name
          <input name="name" required maxLength={120} autoComplete="name" className={inputClass} />
        </label>
        <label className={labelClass}>
          Email
          <input name="email" type="email" required maxLength={254} autoComplete="email" className={inputClass} />
        </label>
        <label className={labelClass}>
          Password (at least 10 characters)
          <input name="password" type="password" required minLength={10} maxLength={128} autoComplete="new-password" className={inputClass} />
        </label>
        <label className={labelClass}>
          Organisation name
          <input name="organization_name" required minLength={2} maxLength={120} className={inputClass} />
        </label>
      </ActionForm>
      <p className="text-sm text-muted">
        Already have an account?{" "}
        <Link href="/login" className="underline">
          Sign in
        </Link>
      </p>
    </main>
  );
}
