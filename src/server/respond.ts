import "server-only";
import type { ApiResponse } from "./http";

/** The API only serves JSON, so responses get the strictest browser policy. */
export const API_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cache-Control": "no-store",
};

export function toResponse({ status, body, headers }: ApiResponse): Response {
  const all = { ...API_HEADERS, ...headers };
  if (status === 204 || body === undefined) return new Response(null, { status, headers: all });
  return new Response(JSON.stringify(body), { status, headers: { ...all, "Content-Type": "application/json" } });
}

const MAX_BODY_BYTES = 64 * 1024;

/** Reads a JSON body without ever buffering more than the limit, whatever Content-Length claims. */
export async function readJson(request: Request): Promise<{ body: unknown } | { error: ApiResponse }> {
  if (!request.body || request.method === "GET") return { body: undefined };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return { error: { status: 413, body: { message: "The request body is too large." } } };
    }
    chunks.push(value);
  }
  if (size === 0) return { body: undefined };
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) {
    return { error: { status: 415, body: { message: "Send JSON with Content-Type: application/json." } } };
  }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { error: { status: 400, body: { message: "The request body is not valid JSON." } } };
  }
}
