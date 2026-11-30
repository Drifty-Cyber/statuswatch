import "server-only";
import { redirect } from "next/navigation";
import { clientIp, readSession } from "./session";

export type ApiError = {
  status: number;
  message: string;
  fieldErrors?: Record<string, string[]>;
};

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

type Options = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  token?: string | null;
  /** Set to false for anonymous calls (login, register, public status pages). */
  auth?: boolean;
};

function apiBaseUrl(): string {
  const url = process.env.STATUSWATCH_API_URL;
  if (!url) {
    throw new Error("STATUSWATCH_API_URL is not set");
  }
  return url.replace(/\/+$/, "");
}

/**
 * Server-side call to the Laravel API. Paths must be built with apiPath() so
 * user input can never change which endpoint is called.
 */
export async function api<T>(path: string, options: Options = {}): Promise<ApiResult<T>> {
  if (!path.startsWith("/") || path.includes("..") || path.includes("//")) {
    throw new Error("Invalid API path");
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = options.token ?? (options.auth === false ? null : await readSession());
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const ip = await clientIp();
  if (ip) {
    headers["X-Forwarded-For"] = ip;
    // When the API is public (Render), it only believes our client IP alongside the shared secret.
    const secret = process.env.WEB_PROXY_SECRET;
    if (secret) {
      headers["X-Statuswatch-Proxy-Secret"] = secret;
      headers["X-Statuswatch-Client-Ip"] = ip;
    }
  }

  const response = await fetch(`${apiBaseUrl()}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: "no-store",
    redirect: "error",
  });

  if (response.status === 204) {
    return { ok: true, data: undefined as T };
  }

  const body = (await response.json().catch(() => ({}))) as { message?: string; errors?: Record<string, string[]> };

  if (!response.ok) {
    return {
      ok: false,
      error: {
        status: response.status,
        message:
          response.status === 429 ? "Too many requests. Please wait a minute and try again." : (body.message ?? "Something went wrong."),
        fieldErrors: body.errors,
      },
    };
  }

  return { ok: true, data: body as T };
}

/**
 * For pages: unwraps { data } and handles the common failures (sign-in expired, not found).
 */
export async function load<T>(path: string, next = "/app"): Promise<T | null> {
  const result = await api<{ data: T }>(path);
  if (result.ok) return result.data.data;
  if (result.error.status === 401) redirect(`/login?next=${encodeURIComponent(next)}`);
  if (result.error.status === 404 || result.error.status === 403) return null;
  throw new Error(`API ${path} returned ${result.error.status}`);
}

/** First validation message, or the general message. */
export function firstError(error: ApiError): string {
  const field = error.fieldErrors ? Object.values(error.fieldErrors)[0]?.[0] : undefined;
  return field ?? error.message;
}
