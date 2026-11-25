<?php

use App\Models\CheckResult;
use App\Models\MaintenanceWindow;
use App\Models\Monitor;
use App\Models\Role;

beforeEach(function () {
    ['org' => $this->org, 'headers' => $this->headers] = orgWithMember(Role::Admin);
    $this->monitor = monitorFor($this->org, ['name' => 'Web']);
    $this->base = "/api/orgs/{$this->org->slug}";
});

it('schedules, edits and deletes a maintenance window', function () {
    $id = $this->postJson("{$this->base}/maintenance", [
        'title' => 'Upgrade', 'starts_at' => now()->addHour()->toIso8601String(), 'ends_at' => now()->addHours(2)->toIso8601String(),
        'monitor_ids' => [$this->monitor->id],
    ], $this->headers)->assertCreated()->assertJsonPath('data.state', 'scheduled')->json('data.id');

    $this->patchJson("{$this->base}/maintenance/{$id}", ['title' => 'Bigger upgrade'], $this->headers)->assertOk()->assertJsonPath('data.title', 'Bigger upgrade');
    $this->deleteJson("{$this->base}/maintenance/{$id}", [], $this->headers)->assertNoContent();
});

it('validates maintenance windows', function (array $override, string $field) {
    $payload = $override + [
        'title' => 'Upgrade', 'starts_at' => now()->addHour()->toIso8601String(), 'ends_at' => now()->addHours(2)->toIso8601String(),
        'monitor_ids' => [$this->monitor->id],
    ];

    $this->postJson("{$this->base}/maintenance", $payload, $this->headers)->assertUnprocessable()->assertJsonValidationErrors($field);
})->with([
    'ends before start' => [['ends_at' => '2020-01-01T00:00:00Z'], 'ends_at'],
    'too long' => [['ends_at' => '2099-01-01T00:00:00Z', 'starts_at' => '2098-12-01T00:00:00Z'], 'ends_at'],
    'no monitors' => [['monitor_ids' => []], 'monitor_ids'],
]);

it('refuses another organisation\'s monitors and windows', function () {
    ['org' => $other] = orgWithMember();
    $otherMonitor = monitorFor($other);
    $otherWindow = asTenant($other, fn () => MaintenanceWindow::create(['title' => 'Theirs', 'starts_at' => now(), 'ends_at' => now()->addHour()]));

    $this->postJson("{$this->base}/maintenance", [
        'title' => 'Sneaky', 'starts_at' => now()->toIso8601String(), 'ends_at' => now()->addHour()->toIso8601String(), 'monitor_ids' => [$otherMonitor->id],
    ], $this->headers)->assertUnprocessable()->assertJsonValidationErrors('monitor_ids.0');

    $this->patchJson("{$this->base}/maintenance/{$otherWindow->id}", ['title' => 'pwned'], $this->headers)->assertNotFound();
    $this->deleteJson("{$this->base}/maintenance/{$otherWindow->id}", [], $this->headers)->assertNotFound();
    expect(collect($this->getJson("{$this->base}/maintenance", $this->headers)->json('data'))->pluck('title')->all())->not->toContain('Theirs');
});

it('summarises the organisation on the dashboard', function () {
    $down = monitorFor($this->org, ['name' => 'Down one']);
    Monitor::withoutTenancy()->whereKey($down->id)->update(['status' => 'down']);
    Monitor::withoutTenancy()->whereKey($this->monitor->id)->update(['status' => 'up']);

    asTenant($this->org, function () {
        foreach ([true, true, true, false] as $i => $ok) {
            CheckResult::create(['monitor_id' => $this->monitor->id, 'checked_at' => now()->subMinutes($i + 1), 'ok' => $ok, 'response_time_ms' => 100 * ($i + 1)]);
        }
    });

    $data = $this->getJson("{$this->base}/dashboard", $this->headers)->assertOk()->json('data');

    expect($data['counts'])->toMatchArray(['up' => 1, 'down' => 1])
        ->and($data['uptime_24h'])->toEqual(75)
        ->and(collect($data['monitors'])->firstWhere('name', 'Web')['avg_ms_24h'])->toBe(250);
});

it('returns a response-time series for charts', function () {
    asTenant($this->org, function () {
        CheckResult::create(['monitor_id' => $this->monitor->id, 'checked_at' => now()->subMinutes(3), 'ok' => true, 'response_time_ms' => 120]);
        CheckResult::create(['monitor_id' => $this->monitor->id, 'checked_at' => now()->subMinutes(2), 'ok' => false, 'response_time_ms' => 80]);
    });

    $series = $this->getJson("{$this->base}/monitors/{$this->monitor->id}/results?range=24h", $this->headers)->assertOk()->json('data');

    expect(collect($series)->sum('checks'))->toBe(2)->and(collect($series)->sum('failures'))->toBe(1);
    $this->getJson("{$this->base}/monitors/{$this->monitor->id}/results?range=1y", $this->headers)->assertUnprocessable();
});
