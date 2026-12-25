# ADR 0007: Raw results for 7 days, hourly for 90, daily for 400

Status: accepted (M2); written for the first, Laravel version, now implemented as described in [ADR 0009](0009-nextjs-supabase.md)

## Context

At a 30-second interval one monitor writes 2,880 rows a day; 2,000 monitors write about 5.8 million. The status page needs 90 days of daily uptime; the dashboard needs detailed response times for recent hours and coarse trends beyond.

## Decision

- `check_results` keeps raw rows for `RETENTION_RAW_DAYS` (7), indexed on `(monitor_id, checked_at)`.
- `rollups:run` (hourly) aggregates complete hours from raw rows into `check_rollups` with period `hour`, then days from hourly rows into `day`. Aggregation is an `INSERT ... SELECT ... ON CONFLICT (monitor_id, period, bucket_start) DO UPDATE`, so re-running is idempotent and late results are absorbed on the next run (it always re-aggregates a trailing window).
- `retention:prune` deletes raw rows older than 7 days, hourly older than 90 days and daily older than 400 days, in batches by primary key to avoid long locks and WAL spikes.
- Uptime is `1 - failures / checks`; confirmation checks are excluded so a retry does not double-count an outage.
- Partitioning `check_results` by day would turn pruning into `DROP PARTITION`. It is the next step past roughly 50 million rows and is noted rather than built.

## Consequences

- Status-page reads are at most 90 rows per component.
- Percentiles are not stored (avg and max only); finer detail is available from raw rows for the last 7 days.
