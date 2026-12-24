import { toResponse } from "@/server/respond";

export const dynamic = "force-dynamic";

/** Liveness only: no database call and no version, so it is cheap to hit and reveals nothing. */
export function GET(): Response {
  return toResponse({ status: 200, body: { status: "ok" } });
}
