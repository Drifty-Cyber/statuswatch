# ADR 0005: SSRF guard for monitor targets

Status: accepted (M1); written for the first, Laravel version, now implemented as described in [ADR 0009](0009-nextjs-supabase.md)

## Context

A monitor makes the server fetch a URL or open a TCP socket chosen by a tenant. Without a guard, a tenant can probe the internal network, the database, Redis or cloud metadata endpoints (169.254.169.254), and read results back through response times, status codes and keyword matches.

## Decision

`App\Support\Net\TargetGuard` validates every target at save time and again immediately before each check:

1. Scheme must be `http` or `https`; no userinfo in the URL. TCP ports: 1 to 65535 except a blocklist of internal service ports (SSH, SMTP, databases, Redis, Memcached, Elasticsearch, Docker, Kubernetes and similar).
2. Hostnames `localhost`, `*.localhost`, `*.internal`, `*.local`, `metadata`, `instance-data` and `metadata.google.internal` are rejected before resolving.
3. The host is resolved (A and AAAA). Every address must be public: no loopback, private (RFC 1918, ULA fc00::/7), link-local (169.254/16, fe80::/10), CGNAT 100.64/10, unspecified, multicast, broadcast, reserved, benchmarking and documentation ranges, and no IPv4-mapped, IPv4-compatible, 6to4 or NAT64 forms of those. If any address is bad the target is rejected, because an attacker controls which record a client would use.
4. The HTTP client is pinned to the vetted address with `CURLOPT_RESOLVE`, so a DNS rebinding answer between check and connect cannot redirect the request. TCP checks connect to the vetted IP directly.
5. Redirects are not followed by curl; the runner follows up to 5 itself, running the full guard on each `Location`.
6. `MONITOR_ALLOW_PRIVATE_NETWORKS=true` disables steps 2 and 3 for self-hosters who monitor intranet services. Off by default and in CI.

## Consequences

- A monitor whose DNS later points at a private address starts failing with "target resolves to a blocked address" instead of silently probing internal hosts.
- Response bodies are never returned to the tenant, only whether a keyword matched, which narrows the read-back channel further.
- Tests use a fake resolver, so they never touch the network.
