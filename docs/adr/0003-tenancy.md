# ADR 0003: Row-level tenancy with a fail-loud tenant context

Status: accepted (M1); written for the first, Laravel version, now implemented as described in [ADR 0009](0009-nextjs-supabase.md)

## Context

Many organisations share one database. One missed `where organization_id = ?` leaks another customer's monitors, incidents or webhook URLs. The pattern already proven in PeopleGrid (blueprint D11, D19, D20) fits.

## Decision

- Every organisation-owned table has `organization_id`. Models use the `BelongsToOrganization` trait, which adds a global scope from a request-scoped `TenantContext`, stamps the id on create, refuses to create rows for another organisation, refuses to move rows, and throws `MissingTenantContext` when no context is set. Cross-tenant code (dispatcher, rollups, retention) must call `withoutTenancy()` explicitly.
- Tenant routes live under `/api/orgs/{organization}/...` (slug). The `tenant` middleware resolves the slug, requires a membership and returns 404 for unknown organisations and non-members alike, so membership cannot be probed.
- Roles: owner, admin, member. Members read; admins manage monitors, incidents, maintenance, alert channels and the status page; owners also manage members and invitations. Enforced on every write.
- Queued jobs carry the organisation id and run inside `TenantContext::run()`.
- Public status pages resolve the organisation by slug and expose only rows explicitly marked public.

## Consequences

- Forgetting the scope throws in tests instead of leaking in production.
- A tenant-isolation test suite seeds two organisations and asserts that every tenant endpoint returns 404 for the other organisation's resources.
