import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export const SESSION_COOKIE = "sw_session";
const TOKEN_PATTERN = /^[A-Za-z0-9]{64}$/;

/** The API token lives only in an httpOnly cookie (ADR 0009); browser scripts never see it. */
export async function setSession(token: string, expiresAt: string): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: new Date(expiresAt),
  });
}

export async function readSession(): Promise<string | null> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return value && TOKEN_PATTERN.test(value) ? value : null;
}

export async function clearSession(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}

/** For pages and actions behind sign-in. */
export async function requireSession(next = "/app"): Promise<string> {
  const token = await readSession();
  if (!token) {
    redirect(`/login?next=${encodeURIComponent(next)}`);
  }
  return token;
}
