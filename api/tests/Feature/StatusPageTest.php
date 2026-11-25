<?php

use App\Models\CheckResult;
use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Models\MaintenanceWindow;
use App\Models\Monitor;
use App\Monitoring\Rollups;
use Carbon\CarbonImmutable;

beforeEach(function () {
    $this->travelTo(CarbonImmutable::parse('2026-05-20 12:30:00', 'UTC'));
    ['org' => $this->org] = orgWithMember();
    $this->api = monitorFor($this->org, ['name' => 'API', 'url' => 'https://secret-backend.example.com/health?token=abc']);
    $this->hidden = monitorFor($this->org, ['name' => 'Internal admin', 'is_public' => false]);
    Monitor::withoutTenancy()->whereKey($this->api->id)->update(['status' => 'up', 'last_error' => 'TLS error on 10.0.0.1']);
    $this->url = "/api/status/{$this->org->slug}";
});

it('shows public components with 90 daily bars', function () {
    $data = $this->getJson($this->url)->assertOk()->json('data');

    expect($data['overall'])->toBe('operational')
        ->and(collect($data['components'])->pluck('name')->all())->toBe(['API'])
        ->and($data['components'][0]['days'])->toHaveCount(90)
        ->and(end($data['components'][0]['days'])['date'])->toBe('2026-05-20');
});

it('never exposes targets, errors or private monitors', function () {
    $body = $this->getJson($this->url)->assertOk()->getContent();

    expect($body)->not->toContain('secret-backend')
        ->not->toContain('token=abc')
        ->not->toContain('10.0.0.1')
        ->not->toContain('Internal admin');
});

it('computes daily uptime from rollups and today from raw results', function () {
    asTenant($this->org, function () {
        foreach ([[true, 1], [false, 1], [true, 1], [true, 1]] as $i => [$ok, $daysAgo]) {
            CheckResult::create(['monitor_id' => $this->api->id, 'checked_at' => now()->subDays($daysAgo)->setTime(9, $i), 'ok' => $ok, 'response_time_ms' => 100]);
        }
        CheckResult::create(['monitor_id' => $this->api->id, 'checked_at' => now()->subMinutes(5), 'ok' => false, 'response_time_ms' => 100]);
    });
    app(Rollups::class)->run(CarbonImmutable::now(), trailingHours: 48, trailingDays: 3);

    $days = collect($this->getJson($this->url)->json('data.components.0.days'))->keyBy('date');

    expect($days['2026-05-19']['uptime'])->toEqual(75)
        ->and($days['2026-05-20']['uptime'])->toEqual(0)
        ->and($days['2026-05-18']['uptime'])->toBeNull();
});

it('shows public incidents with a sanitised automatic timeline and hides private ones', function () {
    asTenant($this->org, function () {
        $auto = Incident::create(['monitor_id' => $this->api->id, 'title' => 'API is down', 'status' => 'investigating', 'impact' => 'major', 'source' => 'auto', 'started_at' => now()]);
        IncidentUpdate::create(['incident_id' => $auto->id, 'status' => 'investigating', 'kind' => 'opened', 'message' => 'Blocked: target resolves to 10.0.0.1']);
        Incident::create(['title' => 'Internal only', 'status' => 'investigating', 'impact' => 'minor', 'source' => 'manual', 'is_public' => false, 'started_at' => now()]);
    });

    $response = $this->getJson($this->url)->assertOk();

    expect($response->json('data.overall'))->toBe('partial_outage')
        ->and(collect($response->json('data.active_incidents'))->pluck('title')->all())->toBe(['API is down'])
        ->and($response->getContent())->not->toContain('10.0.0.1')->not->toContain('Internal only');
});

it('reports components under maintenance and upcoming windows', function () {
    asTenant($this->org, function () {
        MaintenanceWindow::create(['title' => 'DB upgrade', 'starts_at' => now()->subMinutes(10), 'ends_at' => now()->addHour()])->monitors()->attach($this->api->id);
        MaintenanceWindow::create(['title' => 'Network work', 'starts_at' => now()->addDays(2), 'ends_at' => now()->addDays(2)->addHour()])->monitors()->attach($this->api->id);
    });

    $data = $this->getJson($this->url)->json('data');

    expect($data['components'][0]['status'])->toBe('maintenance')
        ->and($data['overall'])->toBe('maintenance')
        ->and(collect($data['maintenance'])->pluck('title')->all())->toBe(['DB upgrade', 'Network work']);
});

it('serves the same payload from a serializing cache', function () {
    // Mirrors Redis: values are serialized and objects are not allowed back out.
    config(['cache.stores.array.serialize' => true]);
    app('cache')->forgetDriver('array');

    $first = $this->getJson($this->url)->assertOk()->json('data');
    $second = $this->getJson($this->url)->assertOk()->json('data');

    expect($second)->toBe($first)->and($second['components'])->toBeList()->toHaveCount(1);
});

it('returns 404 for private status pages and malformed slugs', function () {
    $this->org->update(['status_page_public' => false]);

    $this->getJson($this->url)->assertNotFound();
    $this->getJson('/api/status/NOT_A_SLUG')->assertNotFound();
    $this->getJson('/api/status/unknown-org')->assertNotFound();
});

it('only shows the requested organisation', function () {
    ['org' => $other] = orgWithMember();
    monitorFor($other, ['name' => 'Other company API']);

    expect($this->getJson($this->url)->getContent())->not->toContain('Other company API');
});

it('rate-limits status page requests per IP', function () {
    foreach (range(1, 120) as $i) {
        $this->getJson($this->url)->assertOk();
    }

    $this->getJson($this->url)->assertTooManyRequests();
});
