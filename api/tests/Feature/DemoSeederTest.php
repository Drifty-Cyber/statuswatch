<?php

use App\Models\Organization;
use App\Models\User;
use Database\Seeders\DemoSeeder;
use Illuminate\Support\Facades\Hash;

it('seeds a demo organisation whose status page has history', function () {
    $this->seed(DemoSeeder::class);

    $data = $this->getJson('/api/status/'.DemoSeeder::SLUG)->assertOk()->json('data');
    $days = collect($data['components'][0]['days']);

    expect(collect($data['components'])->pluck('name')->all())->toBe(['API', 'Database proxy', 'Website'])
        ->and($data['overall'])->toBe('partial_outage')
        ->and($days->whereNotNull('uptime')->count())->toBeGreaterThanOrEqual(89)
        ->and($data['maintenance'])->toHaveCount(1);
});

it('generates a random owner password instead of a fixed one', function () {
    $this->seed(DemoSeeder::class);

    $user = User::query()->where('email', DemoSeeder::EMAIL)->firstOrFail();
    expect(Hash::check('password', $user->password))->toBeFalse();
});

it('is idempotent', function () {
    $this->seed(DemoSeeder::class);
    $this->seed(DemoSeeder::class);

    expect(Organization::query()->where('slug', DemoSeeder::SLUG)->count())->toBe(1);
});

it('refuses to run in production', function () {
    app()->detectEnvironment(fn () => 'production');

    // Called directly: db:seed's own production prompt is a separate guard.
    expect(fn () => (new DemoSeeder)->setContainer(app())->__invoke())->toThrow(RuntimeException::class, 'refuses');
    expect(Organization::query()->where('slug', DemoSeeder::SLUG)->exists())->toBeFalse();
});
