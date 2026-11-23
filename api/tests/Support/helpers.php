<?php

use App\Models\Membership;
use App\Models\Monitor;
use App\Models\Organization;
use App\Models\Role;
use App\Models\User;
use App\Monitoring\Prober;
use App\Monitoring\ProbeResult;
use App\Support\Net\Resolver;
use App\Support\Tenancy\TenantContext;

/**
 * A resolver that never touches the network.
 */
final class FakeResolver implements Resolver
{
    /** @param array<string, list<string>> $map */
    public function __construct(public array $map = []) {}

    public function resolve(string $host): array
    {
        return $this->map[$host] ?? ['93.184.215.14'];
    }
}

/**
 * A prober that returns scripted results in order (the last one repeats).
 */
final class ScriptedProber implements Prober
{
    /** @var list<ProbeResult> */
    public array $script;

    public int $calls = 0;

    public function __construct(ProbeResult ...$results)
    {
        $this->script = $results;
    }

    public function probe(Monitor $monitor): ProbeResult
    {
        $result = $this->script[min($this->calls, count($this->script) - 1)];
        $this->calls++;

        return $result;
    }
}

function fakeResolver(array $map = []): FakeResolver
{
    $resolver = new FakeResolver($map);
    app()->instance(Resolver::class, $resolver);

    return $resolver;
}

function scriptProber(ProbeResult ...$results): ScriptedProber
{
    $prober = new ScriptedProber(...$results);
    app()->instance(Prober::class, $prober);

    return $prober;
}

/**
 * An organisation with one member of the given role and a bearer token.
 *
 * @return array{org: Organization, user: User, headers: array<string, string>}
 */
function orgWithMember(Role $role = Role::Owner, ?Organization $org = null): array
{
    $org ??= Organization::factory()->create();
    $user = User::factory()->create();
    Membership::create(['organization_id' => $org->id, 'user_id' => $user->id, 'role' => $role]);
    $token = $user->createToken('test', ['*'], now()->addDay())->plainTextToken;

    return ['org' => $org, 'user' => $user, 'headers' => ['Authorization' => "Bearer {$token}", 'Accept' => 'application/json']];
}

/**
 * Run code (usually factories) inside an organisation's tenant context.
 *
 * @template T
 *
 * @param  callable(): T  $callback
 * @return T
 */
function asTenant(Organization $org, callable $callback): mixed
{
    return app(TenantContext::class)->run($org, $callback);
}

function monitorFor(Organization $org, array $attributes = []): Monitor
{
    return asTenant($org, fn () => Monitor::factory()->create($attributes + ['organization_id' => $org->id])->refresh());
}
