<?php

use App\Jobs\RunCheck;
use App\Mail\IncidentAlert;
use App\Models\AlertChannel;
use App\Models\AlertDelivery;
use App\Models\CheckResult;
use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Models\MaintenanceWindow;
use App\Models\Monitor;
use App\Monitoring\ProbeResult;
use App\Monitoring\ResultProcessor;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Queue;

beforeEach(function () {
    Mail::fake();
    ['org' => $this->org] = orgWithMember();
    $this->monitor = monitorFor($this->org, ['name' => 'Checkout API', 'failure_threshold' => 2, 'recovery_threshold' => 2]);
    asTenant($this->org, fn () => AlertChannel::create(['type' => 'email', 'name' => 'Ops', 'config' => ['email' => 'ops@example.com']]));
    $this->t = CarbonImmutable::parse('2026-04-01 10:00:00', 'UTC');
});

function fail(string $error = 'Unexpected status 503'): ProbeResult
{
    return ProbeResult::down($error, 120, 503);
}

function ok(): ProbeResult
{
    return ProbeResult::up(80, 200);
}

/** Runs one scheduled check through the real job, at a given time. */
function runCheck(int $minute): void
{
    test()->travelTo(test()->t->addMinutes($minute));
    RunCheck::dispatchSync(test()->monitor->id, now()->toIso8601String());
}

function fresh(): Monitor
{
    return Monitor::withoutTenancy()->find(test()->monitor->id);
}

function incidents()
{
    return Incident::withoutTenancy()->where('monitor_id', test()->monitor->id)->get();
}

it('does not open an incident for a single failure', function () {
    scriptProber(fail(), ok());

    runCheck(0);
    runCheck(1);

    expect(incidents())->toHaveCount(0)->and(fresh()->status)->toBe('up');
    Mail::assertNothingSent();
});

it('does not open an incident when the confirmation check passes', function () {
    $prober = scriptProber(ok(), fail(), fail(), ok());

    runCheck(0); // up
    runCheck(1); // failure 1
    runCheck(2); // failure 2 -> confirmation runs immediately and passes

    expect($prober->calls)->toBe(4)
        ->and(incidents())->toHaveCount(0)
        ->and(fresh()->status)->toBe('up')
        ->and(fresh()->consecutive_failures)->toBe(0)
        ->and(CheckResult::withoutTenancy()->where('is_confirmation', true)->count())->toBe(1);
});

it('opens one incident after N failures confirmed by a second check, and alerts once', function () {
    scriptProber(ok(), fail(), fail(), fail('Timed out'));

    runCheck(0);
    runCheck(1);
    runCheck(2);

    $incident = incidents()->sole();
    expect(fresh()->status)->toBe('down')
        ->and($incident->source)->toBe('auto')
        ->and($incident->title)->toBe('Checkout API is down')
        ->and($incident->resolved_at)->toBeNull();

    $timeline = IncidentUpdate::withoutTenancy()->where('incident_id', $incident->id)->pluck('kind')->all();
    expect($timeline)->toBe(['opened']);

    Mail::assertSent(IncidentAlert::class, fn (IncidentAlert $m) => $m->hasTo('ops@example.com') && $m->event === 'opened');
    Mail::assertSent(IncidentAlert::class, 1);
    expect(AlertDelivery::withoutTenancy()->sole()->status)->toBe('sent');
});

it('keeps one open incident while the monitor stays down', function () {
    scriptProber(ok(), fail());

    foreach (range(0, 6) as $minute) {
        runCheck($minute);
    }

    expect(incidents())->toHaveCount(1);
    Mail::assertSent(IncidentAlert::class, 1);
});

it('resolves after M consecutive successes, with a timeline and a resolved alert', function () {
    scriptProber(ok(), fail(), fail(), fail(), ok(), fail(), ok(), ok());

    runCheck(0);
    runCheck(1);
    runCheck(2); // + confirmation -> down
    runCheck(5); // 1 success
    runCheck(6); // failure resets the recovery count
    runCheck(7);
    expect(fresh()->status)->toBe('down');

    runCheck(8); // 2nd consecutive success -> up

    $incident = incidents()->sole();
    expect(fresh()->status)->toBe('up')
        ->and($incident->status)->toBe('resolved')
        ->and($incident->resolved_at->equalTo($this->t->addMinutes(8)))->toBeTrue()
        ->and(IncidentUpdate::withoutTenancy()->where('incident_id', $incident->id)->orderBy('id')->pluck('kind')->all())->toBe(['opened', 'resolved']);

    Mail::assertSent(IncidentAlert::class, fn ($m) => $m->event === 'resolved');
    Mail::assertSent(IncidentAlert::class, 2);
});

it('records but never opens incidents during a maintenance window', function () {
    asTenant($this->org, function () {
        $window = MaintenanceWindow::create(['title' => 'DB upgrade', 'starts_at' => $this->t, 'ends_at' => $this->t->addHour()]);
        $window->monitors()->attach($this->monitor->id);
    });
    scriptProber(fail());

    foreach (range(0, 5) as $minute) {
        runCheck($minute);
    }

    expect(incidents())->toHaveCount(0)
        ->and(CheckResult::withoutTenancy()->where('monitor_id', $this->monitor->id)->count())->toBe(6)
        ->and(fresh()->consecutive_failures)->toBe(6);
    Mail::assertNothingSent();
});

it('clears the claim after a scheduled check and skips paused monitors', function () {
    scriptProber(ok());
    Monitor::withoutTenancy()->whereKey($this->monitor->id)->update(['claimed_until' => $this->t->addMinute()]);

    runCheck(0);
    expect(fresh()->claimed_until)->toBeNull();

    Monitor::withoutTenancy()->whereKey($this->monitor->id)->update(['is_paused' => true]);
    runCheck(1);
    expect(CheckResult::withoutTenancy()->count())->toBe(1);
});

describe('flapping', function () {
    beforeEach(function () {
        Queue::fake([RunCheck::class]);
        config(['statuswatch.flapping.threshold' => 4, 'statuswatch.flapping.window_minutes' => 30]);
        // Start from a known-up monitor: the first pending -> x change never counts towards flapping.
        Monitor::withoutTenancy()->whereKey($this->monitor->id)->update(['failure_threshold' => 1, 'recovery_threshold' => 1, 'status' => 'up']);
        $this->processor = app(ResultProcessor::class);
    });

    /** Down (via confirmation) then up again, at a given minute. */
    function bounce(int $minute): void
    {
        asTenant(test()->org, function () use ($minute) {
            $at = test()->t->addMinutes($minute);
            test()->processor->record(fresh(), fail(), null, false, $at);
            test()->processor->record(fresh(), fail(), null, true, $at->addSeconds(5));
            test()->processor->record(fresh(), ok(), null, false, $at->addMinute());
        });
    }

    it('marks a bouncing monitor as flapping and sends one flapping alert instead of a storm', function () {
        bounce(0);  // transitions 1 and 2
        Mail::assertSent(IncidentAlert::class, 2); // opened + resolved

        bounce(3);  // transitions 3 and 4 -> flapping; the resolved alert becomes one flapping alert

        expect(fresh()->is_flapping)->toBeTrue();
        Mail::assertSent(IncidentAlert::class, fn ($m) => $m->event === 'flapping');

        $sentBefore = count(Mail::sent(IncidentAlert::class));
        bounce(6);
        bounce(9);

        // Incidents still open and resolve (the status page stays truthful) but nobody is paged.
        expect(count(Mail::sent(IncidentAlert::class)))->toBe($sentBefore)
            ->and(incidents())->toHaveCount(4)
            ->and(incidents()->whereNull('resolved_at'))->toHaveCount(0);

        $kinds = IncidentUpdate::withoutTenancy()->pluck('kind');
        expect($kinds->filter(fn ($k) => $k === 'flapping'))->toHaveCount(1);
    });

    it('clears the flapping flag after a quiet window', function () {
        bounce(0);
        bounce(3);
        expect(fresh()->is_flapping)->toBeTrue();

        asTenant($this->org, fn () => $this->processor->record(fresh(), ok(), null, false, $this->t->addMinutes(40)));

        expect(fresh()->is_flapping)->toBeFalse();
    });
});
