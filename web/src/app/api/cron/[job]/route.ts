import { after, type NextRequest } from "next/server";
import { clientIpFrom } from "@/server/client-ip";
import { handleJob } from "@/server/jobs";
import { toResponse } from "@/server/respond";
import { getServices } from "@/server/services";

export const runtime = "nodejs";
export const maxDuration = 120;

/** Called by the database's cron (db/supabase-cron.sql). POST only, so no link or prefetch can trigger it. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ job: string }> }): Promise<Response> {
  return toResponse(
    await handleJob(
      {
        job: (await params).job,
        authorization: request.headers.get("authorization"),
        ip: clientIpFrom(request.headers),
        wait: request.nextUrl.searchParams.get("wait") === "1",
        defer: (work) => after(work),
      },
      getServices(),
    ),
  );
}
