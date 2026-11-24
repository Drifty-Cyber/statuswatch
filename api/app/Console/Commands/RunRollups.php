<?php

namespace App\Console\Commands;

use App\Monitoring\Rollups;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;

class RunRollups extends Command
{
    protected $signature = 'rollups:run';

    protected $description = 'Aggregate raw check results into hourly and daily rollups';

    public function handle(Rollups $rollups): int
    {
        $result = $rollups->run(CarbonImmutable::now());
        $this->info("Hourly rows: {$result['hourly']}, daily rows: {$result['daily']}");

        return self::SUCCESS;
    }
}
