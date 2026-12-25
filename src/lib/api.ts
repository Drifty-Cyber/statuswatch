import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { handleApi } from "@/server/api";
import { clientIpFrom } from "@/server/client-ip";
import { busyPath } from "./busy";
import { readSession } from "./session";

export type ApiError = {
  status: number;
  message: string;
  fieldErrors?: Record<string, string[]>;
};

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

type Options = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  /** Set to false for anonymous calls (login, register, public status pages). */
  auth?: boolean;
};

/**
 * Calls the backend in this same process, through the same entry point as the HTTP API, so pages
 * and server actions get no shortcut around authentication, roles, tenancy or rate limits.
 * Paths must be built with apiPath() so user input can never change which endpoint is called.
 */
export async function api<T>(path: string, options: Options = {}): Promise<ApiResult<T>> {
  if (!path.startsWith("/") || path.includes("..") || path.includes("//")) {
    throw new Error("Invalid API path");
  }

  const [pathname, search] = path.split("?");
  const { status, body } = await handleApi({
    method: options.method ?? "GET",
    path: pathname,
    query: new URLSearchParams(search),
    body: options.body,
    token: options.auth === false ? null : await readSession(),
    ip: clientIpFrom(await headers()),
    defer: (work) => after(work),
  });

  if (status >= 400) {
    const problem = (body ?? {}) as { message?: string; errors?: Record<string, string[]> };
    return {
      ok: false,
      error: {
        status,
        message: status === 429 ? "Too many requests. Please wait a minute and try again." : (problem.message ?? "Something went wrong."),
        fieldErrors: problem.errors,
      },
    };
  }

  return { ok: true, data: body as T };
}

/**
 * For pages: unwraps { data } and handles the common failures (sign-in expired,
 * not found, too many requests). Only a 401 ever leads to the sign-in page.
 */
export async function load<T>(path: string, next = "/app"): Promise<T | null> {
  const result = await api<{ data: T }>(path);
  if (result.ok) return result.data.data;
  if (result.error.status === 401) redirect(`/login?next=${encodeURIComponent(next)}`);
  if (result.error.status === 429) redirect(busyPath(next));
  if (result.error.status === 404 || result.error.status === 403) return null;
  throw new Error(`API ${path} returned ${result.error.status}`);
}

/** First validation message, or the general message. */
export function firstError(error: ApiError): string {
  const field = error.fieldErrors ? Object.values(error.fieldErrors)[0]?.[0] : undefined;
  return field ?? error.message;
}
