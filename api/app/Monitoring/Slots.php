<?php

namespace App\Monitoring;

use Carbon\CarbonImmutable;

/**
 * Fixed-grid slot arithmetic (ADR 0004). A monitor's slots are
 * jitter + k * interval milliseconds since the Unix epoch.
 */
final class Slots
{
    /**
     * The first slot strictly after $now. Independent of when the last check
     * finished, so there is no drift, and missed slots are skipped, not replayed.
     */
    public static function next(int $intervalSeconds, int $jitterMs, CarbonImmutable $now): CarbonImmutable
    {
        $intervalMs = $intervalSeconds * 1000;
        $nowMs = (int) $now->getPreciseTimestamp(3);
        $k = intdiv($nowMs - $jitterMs, $intervalMs);

        if ($nowMs - $jitterMs < 0) {
            $k--;
        }

        $nextMs = ($k + 1) * $intervalMs + $jitterMs;

        return CarbonImmutable::createFromTimestampMsUTC($nextMs);
    }
}
