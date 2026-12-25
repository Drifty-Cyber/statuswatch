import { safeNextPath } from "./paths";

/** Every limit a page view can reach counts per minute (server/routes.ts, server/api.ts). */
const RETRY_SECONDS = 60;

/** Where a rate-limited page sends the visitor. A page cannot answer 429 itself, a route handler can. */
export function busyPath(back: string): string {
  return `/too-many-requests?next=${encodeURIComponent(back)}`;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A 429 people can read, with a link back to the page they wanted. It touches neither database nor session. */
export function busyResponse(back: unknown): Response {
  const href = escapeHtml(safeNextPath(back, "/"));
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Too many requests</title>
<style>
:root { color-scheme: light dark }
body { margin: 0; min-height: 100vh; display: grid; place-content: center; padding: 1.5rem; box-sizing: border-box; font: 1rem/1.6 system-ui, sans-serif }
main { max-width: 28rem }
h1 { margin: 0 0 .5rem; font-size: 1.5rem; line-height: 1.25 }
</style>
</head>
<body>
<main>
<h1>Too many requests</h1>
<p>Too many pages were opened from your network or account in the last minute. Try again shortly. If you are signed in, you still are.</p>
<p><a href="${href}">Try again</a></p>
</main>
</body>
</html>
`;
  return new Response(html, {
    status: 429,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(RETRY_SECONDS) },
  });
}
