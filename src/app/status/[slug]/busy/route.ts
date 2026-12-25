import { busyResponse } from "@/lib/busy";
import { isSlug } from "@/lib/paths";

/** Under /status/, because status pages may be embedded in other sites and the rest of the app may not. */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params;
  return busyResponse(isSlug(slug) ? `/status/${slug}` : "/");
}
