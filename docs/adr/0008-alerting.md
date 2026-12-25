# ADR 0008: Idempotent alert deliveries through the queue

Status: accepted (M3); the unique deliveries still apply, the queue is superseded by [ADR 0009](0009-nextjs-supabase.md)

## Context

Alerts go to email and Slack incoming webhooks. Providers fail, workers restart, and a retried job must not post the same "down" alert twice.

## Decision

- Incident events (opened, resolved, flapping) create one `alert_deliveries` row per enabled channel, unique on `(alert_channel_id, incident_id, event)`. Rows are created after the transaction commits and a delivery job is dispatched on the `alerts` queue.
- The job sends and marks the row `sent`; it retries with backoff (3 attempts) and marks it `failed` with the error after the last. A channel disabled or deleted before sending marks the row `skipped`.
- Slack webhook URLs must be `https://hooks.slack.com/services/...` and are stored encrypted. Locally and in tests the Slack driver is `log` (writes the payload to the log) unless `SLACK_DRIVER=http`; email uses the `log` mailer locally.

## Consequences

- At-least-once delivery, deduplicated by row. A crash between sending and marking sent can resend once, which is accepted.
- The alert system only ever calls Slack's host, so it is not an SSRF channel.
