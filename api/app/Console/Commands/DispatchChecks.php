<?php

namespace App\Console\Commands;

use App\Monitoring\Dispatcher;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;

/**
 * Started every minute by the scheduler. Ticks every few seconds until the
 * minute is almost over, so 30-second monitors run on time (ADR 0004).
 */
class DispatchChecks extends Command
{
    protected $signature = 'monitors:dispatch {--once : Run a single tick and exit}';

    protected $description = 'Claim due monitors and queue their checks';

    public function handle(Dispatcher $dispatcher): int
    {
        $tick = max(1, (int) config('statuswatch.checks.tick_seconds'));
        $deadline = microtime(true) + 60 - $tick;

        do {
            $started = microtime(true);
            $report = $dispatcher->tick(CarbonImmutable::now());

            if ($this->option('once')) {
                $this->info("Claimed {$report['claimed']} monitors".($report['skipped_backlog'] ? ' (backlog: skipped)' : '').", max lag {$report['max_lag_ms']} ms");

                return self::SUCCESS;
            }

            $sleep = $tick - (microtime(true) - $started);
            if ($sleep > 0) {
                usleep((int) ($sleep * 1_000_000));
            }
        } while (microtime(true) < $deadline);

        return self::SUCCESS;
    }
}
