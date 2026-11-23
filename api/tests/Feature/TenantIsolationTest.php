<?php

use App\Models\Invitation;
use App\Models\Membership;
use App\Models\Monitor;
use App\Models\Role;
use App\Support\Tenancy\MissingTenantContext;

/*
 * Two organisations, each with an owner. Every tenant endpoint must treat the
 * other organisation's resources as if they do not exist (ADR 0003).
 */
beforeEach(function () {
    fakeResolver();
    ['org' => $this->a, 'headers' => $this->aHeaders] = orgWithMember(Role::Owner);
    ['org' => $this->b, 'headers' => $this->bHeaders] = orgWithMember(Role::Owner);
    $this->bMonitor = monitorFor($this->b, ['name' => 'B secret']);
});

it('hides organisations the user is not a member of', function () {
    $this->getJson("/api/orgs/{$this->b->slug}", $this->aHeaders)->assertNotFound();
    $this->getJson("/api/orgs/{$this->b->slug}/monitors", $this->aHeaders)->assertNotFound();
    $this->getJson('/api/orgs/does-not-exist', $this->aHeaders)->assertNotFound();
});

it('returns 404 for another organisation\'s monitor on every monitor route', function (string $method, string $path) {
    $url = "/api/orgs/{$this->a->slug}/monitors/{$this->bMonitor->id}{$path}";

    $this->json($method, $url, ['name' => 'hijack', 'url' => 'https://example.com'], $this->aHeaders)->assertNotFound();
})->with([
    ['GET', ''], ['PATCH', ''], ['DELETE', ''], ['GET', '/results'],
    ['POST', '/pause'], ['POST', '/resume'], ['POST', '/check'],
]);

it('lists only the current organisation\'s monitors', function () {
    monitorFor($this->a, ['name' => 'A visible']);

    $names = collect($this->getJson("/api/orgs/{$this->a->slug}/monitors", $this->aHeaders)->assertOk()->json('data'))->pluck('name');

    expect($names->all())->toBe(['A visible']);
});

it('leaves the other organisation\'s data untouched after attempts', function () {
    $this->deleteJson("/api/orgs/{$this->a->slug}/monitors/{$this->bMonitor->id}", [], $this->aHeaders);

    expect(Monitor::withoutTenancy()->find($this->bMonitor->id)?->name)->toBe('B secret');
});

it('cannot touch members or invitations of another organisation', function () {
    $bMembership = Membership::query()->where('organization_id', $this->b->id)->firstOrFail();
    $this->patchJson("/api/orgs/{$this->a->slug}/members/{$bMembership->id}", ['role' => 'member'], $this->aHeaders)->assertNotFound();
    $this->deleteJson("/api/orgs/{$this->a->slug}/members/{$bMembership->id}", [], $this->aHeaders)->assertNotFound();

    $invitation = asTenant($this->b, fn () => Invitation::create([
        'email' => 'x@example.com', 'role' => 'member', 'token_hash' => hash('sha256', 'x'), 'expires_at' => now()->addDay(),
    ]));
    $this->deleteJson("/api/orgs/{$this->a->slug}/invitations/{$invitation->id}", [], $this->aHeaders)->assertNotFound();

    $emails = collect($this->getJson("/api/orgs/{$this->a->slug}/members", $this->aHeaders)->json('data.members'))->pluck('email');
    expect($emails)->toHaveCount(1);
});

it('fails loudly when tenant data is queried without a context', function () {
    Monitor::query()->get();
})->throws(MissingTenantContext::class);

it('refuses to create a row for another organisation', function () {
    asTenant($this->a, fn () => Monitor::factory()->create(['organization_id' => $this->b->id]));
})->throws(LogicException::class);

it('refuses to move a row to another organisation', function () {
    asTenant($this->b, function () {
        $monitor = Monitor::query()->findOrFail($this->bMonitor->id);
        $monitor->organization_id = $this->a->id;
        $monitor->save();
    });
})->throws(LogicException::class);
