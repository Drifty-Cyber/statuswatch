<?php

use App\Models\Monitor;
use App\Models\Role;
use Illuminate\Support\Facades\Queue;

beforeEach(function () {
    fakeResolver([
        'api.example.com' => ['93.184.215.14'],
        'intranet.example.com' => ['10.0.0.8'],
    ]);
    ['org' => $this->org, 'headers' => $this->headers] = orgWithMember(Role::Admin);
    $this->base = "/api/orgs/{$this->org->slug}/monitors";
});

it('creates an HTTP monitor that is due immediately', function () {
    $data = $this->postJson($this->base, [
        'name' => 'API', 'type' => 'http', 'url' => 'https://api.example.com/health', 'interval_seconds' => 30, 'timeout_seconds' => 10,
    ], $this->headers)->assertCreated()->json('data');

    expect($data['status'])->toBe('pending')->and($data['interval_seconds'])->toBe(30);

    $monitor = asTenant($this->org, fn () => Monitor::query()->findOrFail($data['id']));
    expect($monitor->next_check_at->lessThanOrEqualTo(now()))->toBeTrue()
        ->and($monitor->jitter_offset_ms)->toBeLessThan(30_000);
});

it('creates keyword and TCP monitors', function () {
    $this->postJson($this->base, ['name' => 'Home', 'type' => 'keyword', 'url' => 'https://api.example.com/', 'keyword' => 'Welcome'], $this->headers)
        ->assertCreated()->assertJsonPath('data.keyword_mode', 'present');

    $this->postJson($this->base, ['name' => 'TLS', 'type' => 'tcp', 'host' => 'api.example.com', 'port' => 443], $this->headers)
        ->assertCreated()->assertJsonPath('data.url', null);
});

it('validates interval, timeout and thresholds', function (array $payload, string $field) {
    $this->postJson($this->base, $payload + ['name' => 'x', 'type' => 'http', 'url' => 'https://api.example.com/'], $this->headers)
        ->assertUnprocessable()->assertJsonValidationErrors($field);
})->with([
    [['interval_seconds' => 10], 'interval_seconds'],
    [['interval_seconds' => 30, 'timeout_seconds' => 30], 'timeout_seconds'],
    [['failure_threshold' => 0], 'failure_threshold'],
    [['expected_status_min' => 300, 'expected_status_max' => 200], 'expected_status_max'],
    [['method' => 'DELETE'], 'method'],
]);

it('rejects internal targets at save time (SSRF)', function (array $payload, string $field) {
    $this->postJson($this->base, $payload + ['name' => 'x'], $this->headers)
        ->assertUnprocessable()->assertJsonValidationErrors($field);
})->with([
    [['type' => 'http', 'url' => 'http://169.254.169.254/latest/meta-data/'], 'url'],
    [['type' => 'http', 'url' => 'http://127.0.0.1:8000/api'], 'url'],
    [['type' => 'http', 'url' => 'http://localhost/'], 'url'],
    [['type' => 'http', 'url' => 'https://intranet.example.com/'], 'url'],
    [['type' => 'http', 'url' => 'gopher://api.example.com/'], 'url'],
    [['type' => 'keyword', 'url' => 'http://[::1]/', 'keyword' => 'x'], 'url'],
    [['type' => 'tcp', 'host' => '10.0.0.5', 'port' => 443], 'host'],
    [['type' => 'tcp', 'host' => 'api.example.com', 'port' => 6379], 'host'],
]);

it('re-validates the target when it changes', function () {
    $monitor = monitorFor($this->org, ['url' => 'https://api.example.com/']);

    $this->patchJson("{$this->base}/{$monitor->id}", ['url' => 'http://169.254.169.254/'], $this->headers)
        ->assertUnprocessable()->assertJsonValidationErrors('url');
});

it('pauses and resumes', function () {
    $monitor = monitorFor($this->org);

    $this->postJson("{$this->base}/{$monitor->id}/pause", [], $this->headers)->assertOk()->assertJsonPath('data.status', 'paused');
    $this->postJson("{$this->base}/{$monitor->id}/resume", [], $this->headers)->assertOk()->assertJsonPath('data.is_paused', false);
});

it('forbids members from changing monitors', function () {
    ['headers' => $memberHeaders] = orgWithMember(Role::Member, $this->org);
    $monitor = monitorFor($this->org);

    $this->getJson($this->base, $memberHeaders)->assertOk();
    $this->postJson($this->base, ['name' => 'x', 'type' => 'http', 'url' => 'https://api.example.com/'], $memberHeaders)->assertForbidden();
    $this->deleteJson("{$this->base}/{$monitor->id}", [], $memberHeaders)->assertForbidden();
    $this->postJson("{$this->base}/{$monitor->id}/check", [], $memberHeaders)->assertForbidden();
});

it('forbids admins from managing the team', function () {
    $this->postJson("/api/orgs/{$this->org->slug}/invitations", ['email' => 'a@example.com', 'role' => 'admin'], $this->headers)->assertForbidden();
});

it('caps the number of monitors per organisation', function () {
    config(['statuswatch.max_monitors_per_org' => 1]);
    monitorFor($this->org);

    $this->postJson($this->base, ['name' => 'x', 'type' => 'http', 'url' => 'https://api.example.com/'], $this->headers)->assertUnprocessable();
});

it('rate-limits manual checks per monitor', function () {
    Queue::fake();
    $monitor = monitorFor($this->org);

    foreach (range(1, 3) as $i) {
        $this->postJson("{$this->base}/{$monitor->id}/check", [], $this->headers)->assertAccepted();
    }

    $this->postJson("{$this->base}/{$monitor->id}/check", [], $this->headers)->assertTooManyRequests();
});
