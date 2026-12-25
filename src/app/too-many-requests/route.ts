import type { NextRequest } from "next/server";
import { busyResponse } from "@/lib/busy";

export function GET(request: NextRequest): Response {
  return busyResponse(request.nextUrl.searchParams.get("next"));
}
