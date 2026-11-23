<?php

namespace App\Monitoring;

use App\Models\Monitor;
use Carbon\CarbonImmutable;
use DateTimeInterface;
use Illuminate\Support\Facades\DB;

/**
 * Read side for dashboards and status pages. Callers pass monitor ids that
 * were already loaded through the tenant scope.
 */
class Stats
{
    /**
     * Uptime and average response since a time. Raw results cover the last
     * 7 days; older windows come from hourly rollups plus the raw tail.
     *
     * @param  list<int>  $monitorIds
     * @return array<int, array{uptime: float|null, avg_ms: int|null, checks: int}>
     */
    public function uptimeSince(array $monitorIds, DateTimeInterface $since): array
    {
        if ($monitorIds === []) {
            return [];
        }

        $since = CarbonImmutable::instance($since);
        $rawFrom = CarbonImmutable::now()->subDays((int) config('statuswatch.retention.raw_days'))->startOfHour();
        $placeholders = implode(',', array_fill(0, count($monitorIds), '?'));

        if ($since->greaterThanOrEqualTo($rawFrom)) {
            $rows = DB::select(
                "SELECT monitor_id, count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures,
                        sum(coalesce(response_time_ms, 0)) AS total_ms
                 FROM check_results
                 WHERE monitor_id IN ({$placeholders}) AND checked_at >= ? AND is_confirmation = false
                 GROUP BY monitor_id",
                [...$monitorIds, $since],
            );
        } else {
            // Hourly rollups for complete hours before the raw tail, raw rows after.
            $rows = DB::select(
                "SELECT monitor_id, sum(checks) AS checks, sum(failures) AS failures, sum(total_ms) AS total_ms FROM (
                    SELECT monitor_id, checks, failures, total_ms FROM check_rollups
                    WHERE period = 'hour' AND monitor_id IN ({$placeholders}) AND bucket_start >= ? AND bucket_start < ?
                    UNION ALL
                    SELECT monitor_id, 1, CASE WHEN ok THEN 0 ELSE 1 END, coalesce(response_time_ms, 0) FROM check_results
                    WHERE monitor_id IN ({$placeholders}) AND checked_at >= ? AND is_confirmation = false
                 ) t GROUP BY monitor_id",
                [...$monitorIds, $since, $rawFrom, ...$monitorIds, $rawFrom],
            );
        }

        $out = [];
        foreach ($rows as $row) {
            $checks = (int) $row->checks;
            $out[(int) $row->monitor_id] = [
                'uptime' => $checks > 0 ? round(100 * (1 - ((int) $row->failures) / $checks), 3) : null,
                'avg_ms' => $checks > 0 ? (int) round(((int) $row->total_ms) / $checks) : null,
                'checks' => $checks,
            ];
        }

        return $out;
    }

    /**
     * Chart series: 24h from raw rows in 10-minute bins, 7d and 30d from hourly rollups.
     *
     * @return list<array{t: string, avg_ms: int|null, max_ms: int|null, checks: int, failures: int}>
     */
    public function series(Monitor $monitor, string $range): array
    {
        if ($range === '24h') {
            $rows = DB::select(
                "SELECT date_bin('10 minutes', checked_at, TIMESTAMPTZ '2000-01-01') AS t,
                        avg(response_time_ms) AS avg_ms, max(response_time_ms) AS max_ms,
                        count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures
                 FROM check_results
                 WHERE monitor_id = ? AND checked_at >= ? AND is_confirmation = false
                 GROUP BY 1 ORDER BY 1",
                [$monitor->id, now()->subDay()],
            );
        } else {
            $rows = DB::select(
                "SELECT bucket_start AS t, avg_ms, max_ms, checks, failures
                 FROM check_rollups
                 WHERE monitor_id = ? AND period = 'hour' AND bucket_start >= ?
                 ORDER BY bucket_start",
                [$monitor->id, now()->subDays($range === '7d' ? 7 : 30)],
            );
        }

        return array_map(fn ($r) => [
            't' => CarbonImmutable::parse($r->t)->toIso8601String(),
            'avg_ms' => $r->avg_ms !== null ? (int) round((float) $r->avg_ms) : null,
            'max_ms' => $r->max_ms !== null ? (int) $r->max_ms : null,
            'checks' => (int) $r->checks,
            'failures' => (int) $r->failures,
        ], $rows);
    }

    /**
     * One entry per day for the status page bars, oldest first.
     *
     * @param  list<int>  $monitorIds
     * @return array<int, list<array{date: string, uptime: float|null}>>
     */
    public function dailyBars(array $monitorIds, int $days = 90): array
    {
        $today = CarbonImmutable::now('UTC')->startOfDay();
        $from = $today->subDays($days - 1);
        $out = [];

        foreach ($monitorIds as $id) {
            $out[$id] = [];
        }

        if ($monitorIds === []) {
            return $out;
        }

        $placeholders = implode(',', array_fill(0, count($monitorIds), '?'));
        $rows = DB::select(
            "SELECT monitor_id, bucket_start, checks, failures FROM check_rollups
             WHERE period = 'day' AND monitor_id IN ({$placeholders}) AND bucket_start >= ?",
            [...$monitorIds, $from],
        );

        $byKey = [];
        foreach ($rows as $row) {
            $byKey[$row->monitor_id.'|'.CarbonImmutable::parse($row->bucket_start)->utc()->toDateString()] = $row;
        }

        // Today is not rolled up yet at the day level until the next hourly run; use raw rows for it.
        $todayRaw = [];
        foreach (DB::select(
            "SELECT monitor_id, count(*) AS checks, sum(CASE WHEN ok THEN 0 ELSE 1 END) AS failures FROM check_results
             WHERE monitor_id IN ({$placeholders}) AND checked_at >= ? AND is_confirmation = false GROUP BY monitor_id",
            [...$monitorIds, $today],
        ) as $row) {
            $todayRaw[(int) $row->monitor_id] = $row;
        }

        foreach ($monitorIds as $id) {
            for ($d = $from; $d->lessThanOrEqualTo($today); $d = $d->addDay()) {
                $date = $d->toDateString();
                $row = $d->equalTo($today) ? ($todayRaw[$id] ?? null) : ($byKey[$id.'|'.$date] ?? null);
                $checks = $row ? (int) $row->checks : 0;
                $out[$id][] = [
                    'date' => $date,
                    'uptime' => $checks > 0 ? round(100 * (1 - ((int) $row->failures) / $checks), 2) : null,
                ];
            }
        }

        return $out;
    }
}
