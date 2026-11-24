<?php

use App\Models\CheckResult;
use App\Models\CheckRollup;
use App\Monitoring\Rollups;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;

beforeEach(function () {
    ['org' => $this->org] = orgWithMember();
    $this->monitor = monitorFor($this->org);
    $this->now = CarbonImmutable::parse('2026-03-10 14:20:00', 'UTC');
});

function result(CarbonImmutable $at, bool $ok, int $ms = 100, bool $confirmation = false): void
{
    asTenant(test()->org, fn () => CheckResult::create([
        'monitor_id' => test()->monitor->id, 'checked_at' => $at, 'ok' => $ok,
        'response_time_ms' => $ms, 'is_confirmation' => $confirmation,
    ]));
}

function rollup(string $period, string $start): ?CheckRollup
{
    return CheckRollup::withoutTenancy()->where('period', $period)->where('bucket_start', CarbonImmutable::parse($start, 'UTC'))->first();
}

it('rolls complete hours into hourly buckets, excluding confirmations', function () {
    result($this->now->setTime(13, 5), true, 100);
    result($this->now->setTime(13, 35), true, 300);
    result($this->now->setTime(13, 50), false, 900);
    result($this->now->setTime(13, 51), false, 900, confirmation: true);
    result($this->now->setTime(14, 10), true, 50); // current hour: not rolled yet

    app(Rollups::class)->run($this->now);

    $hour = rollup('hour', '2026-03-10 13:00:00');
    expect($hour->checks)->toBe(3)
        ->and($hour->failures)->toBe(1)
        ->and($hour->avg_ms)->toBe(433)
        ->and($hour->max_ms)->toBe(900)
        ->and(rollup('hour', '2026-03-10 14:00:00'))->toBeNull();
});

it('rolls hours into days', function () {
    result($this->now->setTime(11, 0), true);
    result($this->now->setTime(12, 0), false);
    result($this->now->setTime(13, 0), true);

    app(Rollups::class)->run($this->now);

    $day = rollup('day', '2026-03-10 00:00:00');
    expect($day->checks)->toBe(3)->and($day->failures)->toBe(1);
});

it('is idempotent and absorbs late results', function () {
    result($this->now->setTime(13, 0), true);
    app(Rollups::class)->run($this->now);
    app(Rollups::class)->run($this->now);

    expect(rollup('hour', '2026-03-10 13:00:00')->checks)->toBe(1);

    result($this->now->setTime(13, 59), false); // arrives late
    app(Rollups::class)->run($this->now->addMinutes(30));

    expect(rollup('hour', '2026-03-10 13:00:00')->checks)->toBe(2)
        ->and(CheckRollup::withoutTenancy()->where('period', 'hour')->count())->toBe(1);
});

it('prunes each tier past its retention, in batches', function () {
    config(['statuswatch.retention.batch_size' => 2]);

    foreach (range(1, 5) as $i) {
        result($this->now->subDays(8)->addMinutes($i), true);
    }
    result($this->now->subDays(6), true);

    $insert = fn (string $period, CarbonImmutable $start) => DB::table('check_rollups')->insert([
        'monitor_id' => $this->monitor->id, 'organization_id' => $this->org->id, 'period' => $period, 'bucket_start' => $start,
        'checks' => 1, 'failures' => 0, 'total_ms' => 1, 'avg_ms' => 1, 'max_ms' => 1,
    ]);
    $insert('hour', $this->now->subDays(91));
    $insert('hour', $this->now->subDays(89));
    $insert('day', $this->now->subDays(401));
    $insert('day', $this->now->subDays(200));

    $deleted = app(Rollups::class)->prune($this->now);

    expect($deleted)->toMatchArray(['raw' => 5, 'hourly' => 1, 'daily' => 1])
        ->and(CheckResult::withoutTenancy()->count())->toBe(1)
        ->and(CheckRollup::withoutTenancy()->count())->toBe(2);
});
