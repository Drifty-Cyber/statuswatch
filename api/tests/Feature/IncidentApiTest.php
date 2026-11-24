<?php

use App\Mail\IncidentAlert;
use App\Models\AlertChannel;
use App\Models\Incident;
use App\Models\Role;
use Illuminate\Support\Facades\Mail;

beforeEach(function () {
    Mail::fake();
    ['org' => $this->org, 'headers' => $this->headers] = orgWithMember(Role::Admin);
    $this->base = "/api/orgs/{$this->org->slug}/incidents";
});

it('creates a manual incident with a timeline and alerts the team', function () {
    asTenant($this->org, fn () => AlertChannel::create(['type' => 'email', 'name' => 'Ops', 'config' => ['email' => 'ops@example.com']]));
    $monitor = monitorFor($this->org);

    $data = $this->postJson($this->base, [
        'title' => 'Payments delayed', 'message' => 'Our card processor is slow.', 'impact' => 'minor', 'monitor_id' => $monitor->id,
    ], $this->headers)->assertCreated()->json('data');

    expect($data['source'])->toBe('manual')
        ->and($data['monitor']['id'])->toBe($monitor->id)
        ->and($data['updates'][0]['kind'])->toBe('opened');
    Mail::assertSent(IncidentAlert::class, 1);
});

it('posts updates and resolves', function () {
    $id = $this->postJson($this->base, ['title' => 'Login errors', 'message' => 'Looking into it'], $this->headers)->json('data.id');

    $this->postJson("{$this->base}/{$id}/updates", ['status' => 'identified', 'message' => 'Bad deploy'], $this->headers)
        ->assertOk()->assertJsonPath('data.status', 'identified');

    $resolved = $this->postJson("{$this->base}/{$id}/updates", ['status' => 'resolved', 'message' => 'Rolled back'], $this->headers)
        ->assertOk()->json('data');

    expect($resolved['resolved_at'])->not->toBeNull()
        ->and(collect($resolved['updates'])->pluck('kind')->all())->toBe(['opened', 'update', 'resolved']);

    $this->postJson("{$this->base}/{$id}/updates", ['status' => 'monitoring', 'message' => 'again'], $this->headers)->assertUnprocessable();
});

it('filters open and resolved incidents', function () {
    $open = $this->postJson($this->base, ['title' => 'Open one', 'message' => 'x'], $this->headers)->json('data.id');
    $done = $this->postJson($this->base, ['title' => 'Done one', 'message' => 'x'], $this->headers)->json('data.id');
    $this->postJson("{$this->base}/{$done}/updates", ['status' => 'resolved', 'message' => 'ok'], $this->headers);

    expect(collect($this->getJson("{$this->base}?state=open", $this->headers)->json('data'))->pluck('id')->all())->toBe([$open]);
});

it('lets members read incidents but not write them', function () {
    ['headers' => $member] = orgWithMember(Role::Member, $this->org);

    $this->getJson($this->base, $member)->assertOk();
    $this->postJson($this->base, ['title' => 'Nope', 'message' => 'x'], $member)->assertForbidden();
});

describe('tenant isolation', function () {
    beforeEach(function () {
        ['org' => $this->other] = orgWithMember();
        $this->otherMonitor = monitorFor($this->other);
        $this->otherIncident = asTenant($this->other, fn () => Incident::create([
            'title' => 'Other', 'status' => 'investigating', 'impact' => 'minor', 'source' => 'manual', 'started_at' => now(),
        ]));
        $this->otherChannel = asTenant($this->other, fn () => AlertChannel::create(['type' => 'email', 'name' => 'x', 'config' => ['email' => 'x@example.com']]));
    });

    it('hides another organisation\'s incidents', function () {
        $this->getJson("{$this->base}/{$this->otherIncident->id}", $this->headers)->assertNotFound();
        $this->postJson("{$this->base}/{$this->otherIncident->id}/updates", ['status' => 'resolved', 'message' => 'x'], $this->headers)->assertNotFound();

        expect($this->getJson($this->base, $this->headers)->json('meta.total'))->toBe(0)
            ->and(Incident::withoutTenancy()->find($this->otherIncident->id)->resolved_at)->toBeNull();
    });

    it('refuses to link another organisation\'s monitor', function () {
        $this->postJson($this->base, ['title' => 'Sneaky', 'message' => 'x', 'monitor_id' => $this->otherMonitor->id], $this->headers)
            ->assertUnprocessable()->assertJsonValidationErrors('monitor_id');
    });

    it('hides another organisation\'s alert channels', function (string $method, string $suffix) {
        $this->json($method, "/api/orgs/{$this->org->slug}/alert-channels/{$this->otherChannel->id}{$suffix}", ['name' => 'pwned'], $this->headers)
            ->assertNotFound();

        expect(AlertChannel::withoutTenancy()->find($this->otherChannel->id)->name)->toBe('x');
    })->with([['PATCH', ''], ['DELETE', ''], ['POST', '/test']]);

    it('never alerts another organisation\'s channels', function () {
        $this->postJson($this->base, ['title' => 'Ours', 'message' => 'x'], $this->headers)->assertCreated();

        Mail::assertNotSent(IncidentAlert::class, fn ($m) => $m->hasTo('x@example.com'));
    });
});
