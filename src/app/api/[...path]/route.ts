import { after, type NextRequest } from "next/server";
import { handleApi } from "@/server/api";
import { clientIpFrom } from "@/server/client-ip";
import { readJson, toResponse } from "@/server/respond";

export const runtime = "nodejs";
export const maxDuration = 90;

/*
 * The JSON API. Authenticated by bearer token only: it never reads the session cookie, so a
 * cross-site request carries no authority and there is no CSRF surface. No CORS headers are sent.
 */
async function handle(request: NextRequest): Promise<Response> {
  const parsed = await readJson(request);
  if ("error" in parsed) return toResponse(parsed.error);

  return toResponse(
    await handleApi({
      method: request.method,
      path: request.nextUrl.pathname.replace(/^\/api/, ""),
      query: request.nextUrl.searchParams,
      body: parsed.body,
      token: /^Bearer ([A-Za-z0-9]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null,
      ip: clientIpFrom(request.headers),
      defer: (work) => after(work),
    }),
  );
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
