<?php

namespace App\Monitoring;

use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;

/**
 * Raw results -> hourly -> daily (ADR 0007). Each step is an idempotent upsert
 * over a trailing window, so reruns are safe and late rows are absorbed.
 */
class Rollups
{
    /**
     * @return array{hourly: int, daily: int}
     */
    public function run(CarbonImmutable $now, int $trailingHours = 3, int $trailingDays = 2): array
    {
        $currentHour = $now->utc()->startOfHour();
        $hourFrom = $currentHour->subHours($trailingHours);
        $dayFrom = $now->utc()->startOfDay()->subDays($trailingDays);

        // Complete hours only. Confirmation checks are excluded so a retry does not double-count.
        $hourly = DB::affectingStatement(<<<'SQL'
            INSERT INTO check_rollups (monitor_id, organization_id, period, bucket_start, checks, failures, total_ms, avg_ms, max_ms)
            SELECT monitor_id, organization_id, 'hour', date_trunc('hour', checked_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
                   count(*), sum(CASE WHEN ok THEN 0 ELSE 1 END), sum(coalesce(response_time_ms, 0)),
                   coalesce(round(avg(response_time_ms)), 0), coalesce(max(response_time_ms), 0)
            FROM check_results
            WHERE checked_at >= ? AND checked_at < ? AND is_confirmation = false
            GROUP BY 1, 2, 4
            ON CONFLICT (monitor_id, period, bucket_start) DO UPDATE SET
                checks = EXCLUDED.checks, failures = EXCLUDED.failures, total_ms = EXCLUDED.total_ms,
                avg_ms = EXCLUDED.avg_ms, max_ms = EXCLUDED.max_ms
            SQL, [$hourFrom, $currentHour]);

        // Days from hourly rows, including today so far (recomputed on every run).
        $daily = DB::affectingStatement(<<<'SQL'
            INSERT INTO check_rollups (monitor_id, organization_id, period, bucket_start, checks, failures, total_ms, avg_ms, max_ms)
            SELECT monitor_id, organization_id, 'day', date_trunc('day', bucket_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
                   sum(checks), sum(failures), sum(total_ms),
                   CASE WHEN sum(checks) > 0 THEN round(sum(total_ms)::numeric / sum(checks)) ELSE 0 END, max(max_ms)
            FROM check_rollups
            WHERE period = 'hour' AND bucket_start >= ? AND bucket_start < ?
            GROUP BY 1, 2, 4
            ON CONFLICT (monitor_id, period, bucket_start) DO UPDATE SET
                checks = EXCLUDED.checks, failures = EXCLUDED.failures, total_ms = EXCLUDED.total_ms,
                avg_ms = EXCLUDED.avg_ms, max_ms = EXCLUDED.max_ms
            SQL, [$dayFrom, $currentHour]);

        return ['hourly' => $hourly, 'daily' => $daily];
    }

    /**
     * Delete expired history in small batches to keep locks and WAL bursts short.
     *
     * @return array{raw: int, hourly: int, daily: int, state_changes: int}
     */
    public function prune(CarbonImmutable $now): array
    {
        $cfg = config('statuswatch.retention');
        $batch = (int) $cfg['batch_size'];

        return [
            'raw' => $this->deleteInBatches('check_results', 'checked_at < ?', [$now->subDays((int) $cfg['raw_days'])], $batch),
            'hourly' => $this->deleteInBatches('check_rollups', "period = 'hour' AND bucket_start < ?", [$now->subDays((int) $cfg['hourly_days'])], $batch),
            'daily' => $this->deleteInBatches('check_rollups', "period = 'day' AND bucket_start < ?", [$now->subDays((int) $cfg['daily_days'])], $batch),
            'state_changes' => $this->deleteInBatches('state_changes', 'changed_at < ?', [$now->subDays((int) $cfg['state_change_days'])], $batch),
        ];
    }

    /**
     * @param  list<mixed>  $bindings
     */
    private function deleteInBatches(string $table, string $where, array $bindings, int $batch): int
    {
        $total = 0;

        do {
            $deleted = DB::affectingStatement(
                "DELETE FROM {$table} WHERE id IN (SELECT id FROM {$table} WHERE {$where} LIMIT {$batch})",
                $bindings,
            );
            $total += $deleted;
        } while ($deleted === $batch);

        return $total;
    }
}
