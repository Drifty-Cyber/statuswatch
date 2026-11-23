<?php

namespace App\Jobs;

use App\Models\Monitor;
use App\Monitoring\Prober;
use App\Monitoring\ResultProcessor;
use App\Support\Tenancy\TenantContext;
use Carbon\CarbonImmutable;
use Illuminate\Contracts\Queue\ShouldBeUnique;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;

/**
 * One check of one monitor. Unique per monitor and kind as a second guard
 * against pile-ups (the dispatcher's claim is the first).
 */
class RunCheck implements ShouldBeUnique, ShouldQueue
{
    use Queueable;

    public int $tries = 1;

    public int $timeout = 60;

    public int $uniqueFor = 120;

    public function __construct(
        public readonly int $monitorId,
        public readonly ?string $scheduledFor = null,
        public readonly bool $confirmation = false,
    ) {}

    public function uniqueId(): string
    {
        return $this->monitorId.($this->confirmation ? ':confirm' : ':scheduled');
    }

    public function handle(Prober $prober, ResultProcessor $processor, TenantContext $tenant): void
    {
        $monitor = Monitor::withoutTenancy()->with('organization')->find($this->monitorId);

        if ($monitor === null) {
            return;
        }

        if ($monitor->is_paused) {
            Monitor::withoutTenancy()->whereKey($monitor->id)->update(['claimed_until' => null]);

            return;
        }

        $tenant->run($monitor->organization, function () use ($monitor, $prober, $processor) {
            $result = $prober->probe($monitor);

            $processor->record(
                $monitor,
                $result,
                $this->scheduledFor ? CarbonImmutable::parse($this->scheduledFor) : null,
                $this->confirmation,
                CarbonImmutable::now(),
            );
        });
    }
}
