<?php

namespace App\Monitoring;

use App\Jobs\RunCheck;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Queue;

/**
 * Claims due monitors and queues their checks (ADR 0004).
 *
 * One statement both selects and claims, with FOR UPDATE SKIP LOCKED, so two
 * dispatchers running at once can never claim the same monitor. The claim
 * moves next_check_at to the next grid slot and sets claimed_until, which
 * stops a slow check from being dispatched again while it is still running.
 */
class Dispatcher
{
    /**
     * @return array{claimed: int, skipped_backlog: bool, max_lag_ms: int}
     */
    public function tick(CarbonImmutable $now): array
    {
        $queue = (string) config('statuswatch.checks.queue');
        $backlog = Queue::size($queue);

        if ($backlog >= (int) config('statuswatch.checks.max_backlog')) {
            Log::warning('Check dispatch paused: queue backlog too deep', ['queue' => $queue, 'backlog' => $backlog]);

            return ['claimed' => 0, 'skipped_backlog' => true, 'max_lag_ms' => 0];
        }

        $rows = $this->claim($now);
        $maxLag = 0;

        foreach ($rows as $row) {
            $scheduledFor = CarbonImmutable::parse($row->scheduled_for);
            $maxLag = max($maxLag, (int) $scheduledFor->diffInMilliseconds($now, true));

            RunCheck::dispatch((int) $row->id, $scheduledFor->toIso8601String())->onQueue($queue);
        }

        if ($rows !== []) {
            Log::info('Checks dispatched', ['count' => count($rows), 'max_lag_ms' => $maxLag]);
        }

        return ['claimed' => count($rows), 'skipped_backlog' => false, 'max_lag_ms' => $maxLag];
    }

    /**
     * @return list<object{id: int, organization_id: int, scheduled_for: string}>
     */
    public function claim(CarbonImmutable $now): array
    {
        $sql = <<<'SQL'
            UPDATE monitors AS m
            SET next_check_at = to_timestamp(
                    ((((CAST(:now_ms AS bigint) - m.jitter_offset_ms) / (GREATEST(m.interval_seconds, CAST(:min1 AS integer)) * 1000)) + 1)
                        * (GREATEST(m.interval_seconds, CAST(:min2 AS integer)) * 1000) + m.jitter_offset_ms) / 1000.0),
                claimed_until = to_timestamp(CAST(:now_ms2 AS bigint) / 1000.0)
                    + make_interval(secs => m.timeout_seconds + CAST(:grace AS integer))
            FROM (
                SELECT id, next_check_at
                FROM monitors
                WHERE is_paused = false
                  AND next_check_at <= to_timestamp(CAST(:now_ms3 AS bigint) / 1000.0)
                  AND (claimed_until IS NULL OR claimed_until < to_timestamp(CAST(:now_ms4 AS bigint) / 1000.0))
                ORDER BY next_check_at
                LIMIT CAST(:batch AS integer)
                FOR UPDATE SKIP LOCKED
            ) AS due
            WHERE m.id = due.id
            RETURNING m.id, m.organization_id, due.next_check_at AS scheduled_for
            SQL;

        $nowMs = (int) $now->getPreciseTimestamp(3);

        return DB::select($sql, [
            'now_ms' => $nowMs,
            'now_ms2' => $nowMs,
            'now_ms3' => $nowMs,
            'now_ms4' => $nowMs,
            'grace' => (int) config('statuswatch.checks.claim_grace_seconds'),
            'batch' => (int) config('statuswatch.checks.batch_size'),
            // Deploy-time floor (MONITOR_MIN_INTERVAL_SECONDS) also slows monitors saved before it was raised.
            'min1' => (int) config('statuswatch.min_interval_seconds'),
            'min2' => (int) config('statuswatch.min_interval_seconds'),
        ]);
    }
}
