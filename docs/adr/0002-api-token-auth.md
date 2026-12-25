# ADR 0002: Bearer tokens from the API, held server-side by the web app

Status: superseded by [ADR 0009](0009-nextjs-supabase.md)

## Context

The dashboard (Next.js) and the API run on different origins in development. Public status pages are anonymous.

## Decision

As in Gatepass ADR 0001: the API issues Sanctum personal access tokens with a 7-day expiry. The Next.js server keeps the token in an httpOnly, SameSite=Lax cookie and calls the API only from server components and server actions. Browser JavaScript never sees the token. Status pages call public, unauthenticated, rate-limited endpoints.

## Consequences

- The API never reads cookies, so it has no CSRF surface. Next.js server actions carry their own origin check.
- XSS in the dashboard cannot read the token.
- Logout deletes the token server-side; expired tokens are rejected through Sanctum's `expiration`.
