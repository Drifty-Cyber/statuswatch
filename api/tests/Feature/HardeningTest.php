<?php

use App\Models\Invitation;
use App\Models\Role;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Str;

/*
 * Cross-cutting protections: response headers, error hygiene, a sweep proving
 * every organisation route checks authentication and membership, and the rate
 * limiters not covered by the feature-specific suites.
 */

it('sends strict security headers on API responses', function (string $path) {
    $response = $this->getJson($path);

    $response->assertHeader('X-Content-Type-Options', 'nosniff')
        ->assertHeader('X-Frame-Options', 'DENY')
        ->assertHeader('Referrer-Policy', 'no-referrer')
        ->assertHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
})->with(['/api/me', '/api/status/unknown-org', '/api/does-not-exist']);

it('does not leak exception details when debug is off', function () {
    config(['app.debug' => false]);
    Route::get('/api/_boom', fn () => throw new RuntimeException('db password is hunter2'));

    $response = $this->getJson('/api/_boom')->assertStatus(500);

    expect($response->getContent())->not->toContain('hunter2')->not->toContain('trace')->not->toContain('RuntimeException');
});

it('requires authentication and membership on every organisation route', function () {
    ['org' => $org] = orgWithMember();
    ['headers' => $outsider] = orgWithMember();

    $routes = collect(Route::getRoutes()->getRoutes())
        ->filter(fn ($r) => str_starts_with($r->uri(), 'api/orgs/{organization}'));

    expect($routes->count())->toBeGreaterThan(25);

    foreach ($routes as $route) {
        $path = '/'.preg_replace('/\{[a-z]+\}/', '1', str_replace('{organization}', $org->slug, $route->uri()));

        foreach (array_diff($route->methods(), ['HEAD']) as $method) {
            $this->json($method, $path)->assertUnauthorized();
            // An outsider cannot even learn that the organisation exists.
            $this->json($method, $path, [], $outsider)->assertNotFound();
        }
    }
});

it('rate-limits registration per IP', function () {
    foreach (range(1, 10) as $i) {
        $this->postJson('/api/auth/register', ['name' => 'x'])->assertUnprocessable();
    }

    $this->postJson('/api/auth/register', ['name' => 'x'])->assertTooManyRequests();
    // Another IP is unaffected.
    $this->withServerVariables(['REMOTE_ADDR' => '203.0.113.50'])->postJson('/api/auth/register', ['name' => 'x'])->assertUnprocessable();
});

it('rate-limits invitations per owner', function () {
    ['org' => $org, 'headers' => $headers] = orgWithMember(Role::Owner);

    foreach (range(1, 30) as $i) {
        $this->postJson("/api/orgs/{$org->slug}/invitations", ['email' => "invitee{$i}@example.com", 'role' => 'member'], $headers)->assertCreated();
    }

    $this->postJson("/api/orgs/{$org->slug}/invitations", ['email' => 'one-more@example.com', 'role' => 'member'], $headers)->assertTooManyRequests();
});

it('rate-limits tenant writes per user', function () {
    ['org' => $org, 'headers' => $headers] = orgWithMember(Role::Admin);
    $monitor = monitorFor($org);

    foreach (range(1, 60) as $i) {
        $this->postJson("/api/orgs/{$org->slug}/monitors/{$monitor->id}/pause", [], $headers)->assertOk();
    }

    $this->postJson("/api/orgs/{$org->slug}/monitors/{$monitor->id}/pause", [], $headers)->assertTooManyRequests();
});

it('rate-limits manual checks per user across monitors', function () {
    Queue::fake();
    ['org' => $org, 'headers' => $headers] = orgWithMember(Role::Admin);
    $monitors = collect(range(1, 7))->map(fn () => monitorFor($org));

    $codes = $monitors->flatMap(fn ($m) => collect(range(1, 3))->map(
        fn () => $this->postJson("/api/orgs/{$org->slug}/monitors/{$m->id}/check", [], $headers)->status(),
    ));

    expect($codes->filter(fn ($c) => $c === 202)->count())->toBe(20)
        ->and($codes->last())->toBe(429);
});

it('applies the general API limit per user', function () {
    ['headers' => $headers] = orgWithMember();

    foreach (range(1, 240) as $i) {
        $this->getJson('/api/me', $headers)->assertOk();
    }

    $this->getJson('/api/me', $headers)->assertTooManyRequests();
});

it('stores invitation tokens only as hashes', function () {
    ['org' => $org, 'headers' => $headers] = orgWithMember(Role::Owner);

    $link = $this->postJson("/api/orgs/{$org->slug}/invitations", ['email' => 'new@example.com', 'role' => 'member'], $headers)->json('data.link');
    $token = Str::afterLast($link, 'token=');

    expect(strlen($token))->toBeGreaterThanOrEqual(40)
        ->and(Invitation::withoutGlobalScopes()->where('token_hash', $token)->exists())->toBeFalse()
        ->and(Invitation::withoutGlobalScopes()->where('token_hash', hash('sha256', $token))->exists())->toBeTrue();
});
