<?php

use App\Models\Monitor;
use App\Models\Organization;
use App\Monitoring\Dispatcher;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;

/*
 * Two dispatchers on two real database connections claim at the same moment.
 * Rows are committed (no wrapping test transaction), so the second connection
 * sees exactly what a second server would. FOR UPDATE SKIP LOCKED must give
 * every monitor to exactly one of them.
 */
it('gives each due monitor to exactly one of two concurrent dispatchers', function () {
    config(['database.connections.pgsql_b' => config('database.connections.pgsql')]);
    $now = CarbonImmutable::now();

    $org = Organization::factory()->create();
    asTenant($org, function () use ($org) {
        Monitor::factory()->count(300)->create(['organization_id' => $org->id]);
    });
    Monitor::withoutTenancy()->update(['next_check_at' => $now->subSecond()]);

    config(['statuswatch.checks.batch_size' => 200]);
    $dispatcher = app(Dispatcher::class);

    // Dispatcher A claims inside an open transaction and holds its row locks...
    DB::connection('pgsql')->beginTransaction();
    $a = collect($dispatcher->claim($now))->pluck('id');

    // ...while dispatcher B runs on a second connection.
    $default = DB::getDefaultConnection();
    DB::setDefaultConnection('pgsql_b');
    try {
        $b = collect($dispatcher->claim($now))->pluck('id');
    } finally {
        DB::setDefaultConnection($default);
    }

    DB::connection('pgsql')->commit();

    expect($a)->toHaveCount(200)
        ->and($b)->toHaveCount(100)
        ->and($a->intersect($b))->toBeEmpty()
        ->and($a->merge($b)->unique())->toHaveCount(300);

    DB::connection('pgsql_b')->disconnect();
});
