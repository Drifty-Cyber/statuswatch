<?php

use App\Http\Middleware\TrustWebProxy;
use App\Models\Monitor;
use App\Models\Organization;
use App\Models\Role;
use App\Models\User;
use App\Monitoring\Dispatcher;
use Carbon\CarbonImmutable;
use Database\Seeders\DemoSeeder;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Queue;

/*
 * Settings used by the Render + Vercel deployment (docs/deploy-render-vercel.md).
 */

const PROXY_SECRET = 'test-proxy-secret-0123456789abcdef0123456789';

function vouched(string $ip, string $secret = PROXY_SECRET): array
{
    return [TrustWebProxy::SECRET_HEADER => $secret, TrustWebProxy::IP_HEADER => $ip];
}

describe('web proxy secret', function () {
    beforeEach(fn () => config(['statuswatch.web_proxy_secret' => PROXY_SECRET]));

    it('rate-limits by the vouched-for visitor IP', function () {
        foreach (range(1, 20) as $i) {
            $this->postJson('/api/auth/login', ['email' => "a{$i}@example.com", 'password' => 'x'], vouched('198.51.100.7'))->assertUnprocessable();
        }

        $this->postJson('/api/auth/login', ['email' => 'a21@example.com', 'password' => 'x'], vouched('198.51.100.7'))->assertTooManyRequests();
        // Another visitor behind the same web server is not affected.
        $this->postJson('/api/auth/login', ['email' => 'b@example.com', 'password' => 'x'], vouched('198.51.100.8'))->assertUnprocessable();
    });

    it('ignores the client-IP header without the right secret', function () {
        foreach (range(1, 20) as $i) {
            $this->postJson('/api/auth/login', ['email' => "c{$i}@example.com", 'password' => 'x'], vouched("198.51.100.{$i}", 'wrong-secret-0123456789abcdef0123456789'))->assertUnprocessable();
        }

        // Every attempt counted against the real source address, despite the rotating header.
        $this->postJson('/api/auth/login', ['email' => 'c21@example.com', 'password' => 'x'], vouched('198.51.100.99', 'wrong'))->assertTooManyRequests();
    });

    it('rejects malformed client IPs', function () {
        foreach (range(1, 20) as $i) {
            $this->postJson('/api/auth/login', ['email' => "d{$i}@example.com", 'password' => 'x'], vouched("not-an-ip-{$i}"))->assertUnprocessable();
        }

        $this->postJson('/api/auth/login', ['email' => 'd21@example.com', 'password' => 'x'], vouched('not-an-ip-x'))->assertTooManyRequests();
    });
});

it('refuses a secret shorter than 32 characters', function () {
    config(['statuswatch.web_proxy_secret' => 'short']);

    foreach (range(1, 20) as $i) {
        $this->postJson('/api/auth/login', ['email' => "e{$i}@example.com", 'password' => 'x'], vouched("198.51.100.{$i}", 'short'))->assertUnprocessable();
    }

    $this->postJson('/api/auth/login', ['email' => 'e21@example.com', 'password' => 'x'], vouched('198.51.100.99', 'short'))->assertTooManyRequests();
});

describe('minimum interval', function () {
    beforeEach(function () {
        fakeResolver(['api.example.com' => ['93.184.215.14']]);
        config(['statuswatch.min_interval_seconds' => 60]);
        ['org' => $this->org, 'headers' => $this->headers] = orgWithMember(Role::Admin);
    });

    it('rejects intervals below the deployment floor', function () {
        $base = "/api/orgs/{$this->org->slug}/monitors";
        $body = ['name' => 'API', 'type' => 'http', 'url' => 'https://api.example.com/'];

        $this->postJson($base, $body + ['interval_seconds' => 30], $this->headers)->assertJsonValidationErrors('interval_seconds');
        $this->postJson($base, $body + ['interval_seconds' => 60], $this->headers)->assertCreated();
    });

    it('schedules existing faster monitors at the floor', function () {
        Queue::fake();
        $now = CarbonImmutable::parse('2026-03-01 12:00:00.001', 'UTC');
        $monitor = monitorFor($this->org, ['interval_seconds' => 30]);
        Monitor::withoutTenancy()->whereKey($monitor->id)->update(['jitter_offset_ms' => 0, 'next_check_at' => $now->subSecond()]);

        app(Dispatcher::class)->claim($now);

        expect(Monitor::withoutTenancy()->find($monitor->id)->next_check_at->toIso8601String())->toBe('2026-03-01T12:01:00+00:00');
    });
});

it('caps monitors per organisation from the environment', function () {
    fakeResolver(['api.example.com' => ['93.184.215.14']]);
    config(['statuswatch.max_monitors_per_org' => 2]);
    ['org' => $org, 'headers' => $headers] = orgWithMember(Role::Admin);
    monitorFor($org);
    monitorFor($org);

    $this->postJson("/api/orgs/{$org->slug}/monitors", ['name' => 'x', 'type' => 'http', 'url' => 'https://api.example.com/'], $headers)->assertUnprocessable();
});

it('allows CORS only from the web app origin', function () {
    config(['cors.allowed_origins' => ['https://statuswatch.example.app']]);

    $this->call('OPTIONS', '/api/status/demo', [], [], [], ['HTTP_ORIGIN' => 'https://statuswatch.example.app', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'GET'])
        ->assertHeader('Access-Control-Allow-Origin', 'https://statuswatch.example.app');

    // With one allowed origin the header is pinned to it, so browsers refuse every other site.
    $evil = $this->call('OPTIONS', '/api/status/demo', [], [], [], ['HTTP_ORIGIN' => 'https://evil.example', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'GET']);
    expect($evil->headers->get('Access-Control-Allow-Origin'))->not->toBe('https://evil.example')->not->toBe('*');
});

it('never allows a wildcard CORS origin by default', function () {
    expect(config('cors.allowed_origins'))->not->toContain('*')->toHaveCount(1);
});

it('falls back to the web app origin when CORS_ALLOWED_ORIGINS is empty', function () {
    $previous = [$_ENV['CORS_ALLOWED_ORIGINS'] ?? null, $_SERVER['CORS_ALLOWED_ORIGINS'] ?? null];
    $_ENV['CORS_ALLOWED_ORIGINS'] = $_SERVER['CORS_ALLOWED_ORIGINS'] = '';

    try {
        $origins = (require config_path('cors.php'))['allowed_origins'];
    } finally {
        foreach (['_ENV', '_SERVER'] as $i => $name) {
            if ($previous[$i] === null) {
                unset($GLOBALS[$name]['CORS_ALLOWED_ORIGINS']);
            } else {
                $GLOBALS[$name]['CORS_ALLOWED_ORIGINS'] = $previous[$i];
            }
        }
    }

    expect($origins)->toBe([rtrim(env('WEB_URL', 'http://localhost:3000'), '/')]);
});

describe('schema preparation', function () {
    it('creates the configured schema and leaves public alone', function () {
        config(['database.connections.pgsql.search_path' => 'statuswatch_prep_test']);
        $this->artisan('statuswatch:prepare-schema')->assertSuccessful();

        expect(DB::scalar("select count(*) from information_schema.schemata where schema_name = 'statuswatch_prep_test'"))->toBe(1);

        // Running again is a no-op, not an error.
        $this->artisan('statuswatch:prepare-schema')->assertSuccessful();
    });

    it('refuses schema names that are not plain identifiers', function () {
        config(['database.connections.pgsql.search_path' => 'x"; drop table users; --']);

        $this->artisan('statuswatch:prepare-schema')->assertFailed();
        expect(DB::getSchemaBuilder()->hasTable('users'))->toBeTrue();
    });
});

it('seeds the demo in production when allowed, with the configured password never printed', function () {
    app()->detectEnvironment(fn () => 'production');
    $password = 'render-generated-'.bin2hex(random_bytes(8));
    config(['statuswatch.demo.allow_in_production' => true, 'statuswatch.demo.owner_password' => $password]);

    $this->artisan('db:seed', ['--class' => DemoSeeder::class, '--force' => true])
        ->doesntExpectOutputToContain($password)
        ->assertSuccessful();

    $user = User::query()->where('email', DemoSeeder::EMAIL)->firstOrFail();
    expect(Hash::check($password, $user->password))->toBeTrue()
        ->and(Organization::query()->where('slug', DemoSeeder::SLUG)->count())->toBe(1);
});
