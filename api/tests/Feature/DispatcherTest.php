<?php

use App\Jobs\RunCheck;
use App\Models\Monitor;
use App\Monitoring\Dispatcher;
use App\Monitoring\Slots;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Queue;

beforeEach(function () {
    Queue::fake();
    ['org' => $this->org] = orgWithMember();
    $this->now = CarbonImmutable::parse('2026-03-01 12:00:07', 'UTC');
    $this->dispatcher = app(Dispatcher::class);
});

function due(array $attrs = []): Monitor
{
    $monitor = monitorFor(test()->org, $attrs);
    Monitor::withoutTenancy()->whereKey($monitor->id)->update(['next_check_at' => $attrs['next_check_at'] ?? test()->now->subSecond()]);

    return Monitor::withoutTenancy()->find($monitor->id);
}

it('queues checks only for due, active, unclaimed monitors', function () {
    $due = due();
    due(['next_check_at' => $this->now->addMinute()]);
    $paused = due();
    Monitor::withoutTenancy()->whereKey($paused->id)->update(['is_paused' => true]);
    $running = due();
    Monitor::withoutTenancy()->whereKey($running->id)->update(['claimed_until' => $this->now->addSeconds(20)]);

    $report = $this->dispatcher->tick($this->now);

    expect($report['claimed'])->toBe(1);
    Queue::assertPushedOn('checks', RunCheck::class, fn (RunCheck $job) => $job->monitorId === $due->id && ! $job->confirmation);
    Queue::assertPushed(RunCheck::class, 1);
});

it('never claims the same monitor twice while its check is in flight', function () {
    due();

    $monitor = Monitor::withoutTenancy()->firstOrFail();

    expect($this->dispatcher->claim($this->now))->toHaveCount(1)
        ->and($this->dispatcher->claim($this->now))->toHaveCount(0);

    // Even once the monitor is due again, a live claim blocks a second dispatch (no pile-up).
    Monitor::withoutTenancy()->whereKey($monitor->id)->update(['next_check_at' => $this->now]);
    expect($this->dispatcher->claim($this->now->addSeconds(5)))->toHaveCount(0);
});

it('re-dispatches once a crashed check claim expires', function () {
    $monitor = due(['timeout_seconds' => 10]);
    $this->dispatcher->claim($this->now);

    // Timeout 10 s + 15 s grace: still claimed at +20 s, free at +26 s.
    expect($this->dispatcher->claim($this->now->addSeconds(20)))->toHaveCount(0)
        ->and(collect($this->dispatcher->claim($this->now->addSeconds(61)))->pluck('id')->all())->toBe([$monitor->id]);
});

it('moves next_check_at to the monitor\'s grid slot', function () {
    $monitor = due(['interval_seconds' => 30]);
    $jitter = $monitor->jitter_offset_ms;

    $this->dispatcher->claim($this->now);
    $next = Monitor::withoutTenancy()->find($monitor->id)->next_check_at;

    expect($next->greaterThan($this->now))->toBeTrue()
        ->and(((int) $next->getPreciseTimestamp(3) - $jitter) % 30_000)->toBe(0)
        ->and($next->toIso8601String())->toBe(Slots::next(30, $jitter, $this->now)->toIso8601String());
});

it('snaps forward after a long outage instead of replaying missed checks', function () {
    $monitor = due(['next_check_at' => $this->now->subHours(3)]);

    expect($this->dispatcher->claim($this->now))->toHaveCount(1);
    Monitor::withoutTenancy()->whereKey($monitor->id)->update(['claimed_until' => null]);

    // Only one check for the whole outage; the next is a single interval away.
    expect($this->dispatcher->claim($this->now))->toHaveCount(0)
        ->and(Monitor::withoutTenancy()->find($monitor->id)->next_check_at->diffInSeconds($this->now, true))->toBeLessThanOrEqual(60);
});

it('applies back-pressure when the checks queue is too deep', function () {
    config(['statuswatch.checks.max_backlog' => 3]);
    $monitor = due();

    foreach (range(1, 3) as $i) {
        RunCheck::dispatch(999_000 + $i)->onQueue('checks');
    }

    $report = $this->dispatcher->tick($this->now);

    expect($report)->toMatchArray(['claimed' => 0, 'skipped_backlog' => true])
        // The monitor stays due and is picked up when the queue drains.
        ->and(Monitor::withoutTenancy()->find($monitor->id)->next_check_at->lessThanOrEqualTo($this->now))->toBeTrue();
});

it('claims in bounded batches, oldest due first', function () {
    config(['statuswatch.checks.batch_size' => 2]);
    $oldest = due(['next_check_at' => $this->now->subSeconds(50)]);
    $middle = due(['next_check_at' => $this->now->subSeconds(30)]);
    due(['next_check_at' => $this->now->subSeconds(10)]);

    $ids = collect($this->dispatcher->claim($this->now))->pluck('id')->sort()->values()->all();

    expect($ids)->toBe([$oldest->id, $middle->id]);
});

it('reports scheduler lag', function () {
    due(['next_check_at' => $this->now->subSeconds(4)]);

    expect($this->dispatcher->tick($this->now)['max_lag_ms'])->toBe(4000);
});
