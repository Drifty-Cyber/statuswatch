<?php

use App\Models\Monitor;
use App\Monitoring\Slots;
use Carbon\CarbonImmutable;

it('returns the next grid point strictly after now', function () {
    $now = CarbonImmutable::parse('2026-01-01 00:00:10', 'UTC');

    expect(Slots::next(30, 0, $now)->toDateTimeString())->toBe('2026-01-01 00:00:30')
        ->and(Slots::next(30, 5_000, $now)->toDateTimeString())->toBe('2026-01-01 00:00:35')
        ->and(Slots::next(60, 0, CarbonImmutable::parse('2026-01-01 00:01:00', 'UTC'))->toDateTimeString())->toBe('2026-01-01 00:02:00');
});

it('does not drift however long checks take', function () {
    $start = CarbonImmutable::parse('2026-01-01 00:00:00.000', 'UTC');
    $jitter = 12_345;
    $slot = Slots::next(30, $jitter, $start);

    // Each check finishes after a random delay; the following slot stays on the grid.
    for ($i = 0; $i < 200; $i++) {
        $finished = $slot->addMilliseconds(random_int(1, 29_000));
        $next = Slots::next(30, $jitter, $finished);

        expect($slot->diffInMilliseconds($next))->toEqual(30_000);
        expect(((int) $next->getPreciseTimestamp(3) - $jitter) % 30_000)->toBe(0);
        $slot = $next;
    }
});

it('skips missed slots after downtime instead of bursting catch-up checks', function () {
    $lastSlot = CarbonImmutable::parse('2026-01-01 00:00:00', 'UTC');
    $backAfterOutage = $lastSlot->addMinutes(17)->addSeconds(4);

    $next = Slots::next(60, 0, $backAfterOutage);

    expect($next->toDateTimeString())->toBe('2026-01-01 00:18:00');
});

it('spreads monitors evenly across the interval with stable jitter', function () {
    $buckets = array_fill(0, 10, 0);

    foreach (range(1, 5000) as $id) {
        $jitter = Monitor::jitterFor($id, 60);
        expect($jitter)->toBeGreaterThanOrEqual(0)->toBeLessThan(60_000);
        $buckets[intdiv($jitter, 6_000)]++;
    }

    // 5,000 monitors over ten 6-second buckets: each within 20% of the 500 mean.
    foreach ($buckets as $count) {
        expect($count)->toBeGreaterThan(400)->toBeLessThan(600);
    }

    expect(Monitor::jitterFor(42, 60))->toBe(Monitor::jitterFor(42, 60));
});
