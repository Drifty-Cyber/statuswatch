import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

const SESSION_COOKIE = "sw_session";
const TOKEN_PATTERN = /^\d+\|[A-Za-z0-9]{40,80}$/;

/** The API token lives only in an httpOnly cookie (ADR 0002); browser scripts never see it. */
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

/** The visitor IP, forwarded so the API rate-limits per person rather than per web server. */
export async function clientIp(): Promise<string | null> {
  const value = (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim();
  return value && /^[0-9a-fA-F:.]{2,45}$/.test(value) ? value : null;
}
