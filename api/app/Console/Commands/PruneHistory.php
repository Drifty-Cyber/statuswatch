<?php

namespace App\Console\Commands;

use App\Monitoring\Rollups;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;

class PruneHistory extends Command
{
    protected $signature = 'retention:prune';

    protected $description = 'Delete check history past its retention period';

    public function handle(Rollups $rollups): int
    {
        $deleted = $rollups->prune(CarbonImmutable::now());
        $this->info('Deleted '.json_encode($deleted));

        return self::SUCCESS;
    }
}
