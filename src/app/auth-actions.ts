"use server";

import { redirect } from "next/navigation";
import type { FormState } from "@/components/action-form";
import { api, firstError } from "@/lib/api";
import { INVITE_TOKEN_PATTERN, safeNextPath } from "@/lib/paths";
import { clearSession, readSession, setSession } from "@/lib/session";

type TokenResponse = { token: string; expires_at: string; organization?: { slug: string } };

function field(formData: FormData, name: string, max: number): string {
  return String(formData.get(name) ?? "").trim().slice(0, max);
}

export async function signIn(_prev: FormState, formData: FormData): Promise<FormState> {
  const email = field(formData, "email", 254);
  const password = String(formData.get("password") ?? "").slice(0, 128);
  const next = safeNextPath(formData.get("next"));

  if (!email || !password) return { error: "Enter your email and password." };

  const result = await api<TokenResponse>("/auth/login", { method: "POST", body: { email, password }, auth: false });
  if (!result.ok) {
    // Only a refused sign-in blames the password; a limit or a fault of ours says so.
    const ours = result.error.status === 429 || result.error.status >= 500;
    return { error: ours ? result.error.message : "Email or password is incorrect." };
  }

  await setSession(result.data.token, result.data.expires_at);
  redirect(next);
}

export async function signUp(_prev: FormState, formData: FormData): Promise<FormState> {
  const body = {
    name: field(formData, "name", 120),
    email: field(formData, "email", 254),
    password: String(formData.get("password") ?? "").slice(0, 128),
    organization_name: field(formData, "organization_name", 120),
  };

  const result = await api<TokenResponse>("/auth/register", { method: "POST", body, auth: false });
  if (!result.ok) return { error: firstError(result.error) };

  await setSession(result.data.token, result.data.expires_at);
  redirect(`/app/${encodeURIComponent(result.data.organization?.slug ?? "")}`);
}

export async function signOut(): Promise<void> {
  if (await readSession()) {
    await api("/auth/logout", { method: "POST" });
  }
  await clearSession();
  redirect("/login");
}

export async function acceptInvitation(_prev: FormState, formData: FormData): Promise<FormState> {
  const token = String(formData.get("token") ?? "");
  if (!INVITE_TOKEN_PATTERN.test(token)) return { error: "This invitation link is not valid." };

  const result = await api<{ data: { slug: string } }>("/invitations/accept", { method: "POST", body: { token } });
  if (!result.ok) {
    if (result.error.status === 401) redirect(`/login?next=${encodeURIComponent(`/invite?token=${token}`)}`);
    return { error: result.error.status === 404 ? "This invitation is invalid, expired, or for a different email." : firstError(result.error) };
  }

  redirect(`/app/${encodeURIComponent(result.data.data.slug)}`);
}
