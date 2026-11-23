<?php

use App\Models\Invitation;
use App\Models\Membership;
use App\Models\Organization;
use App\Models\Role;
use App\Models\User;
use Illuminate\Support\Str;

it('registers a user with a new organisation they own', function () {
    $response = $this->postJson('/api/auth/register', [
        'name' => 'Ada',
        'email' => 'Ada@Example.com',
        'password' => 'correct horse battery',
        'organization_name' => 'Acme Cloud',
    ])->assertCreated();

    expect($response->json('organization.slug'))->toBe('acme-cloud')
        ->and($response->json('token'))->toBeString();

    $user = User::query()->where('email', 'ada@example.com')->firstOrFail();
    expect(Membership::query()->where('user_id', $user->id)->first()->role)->toBe(Role::Owner);
});

it('does not reveal whether an email is registered on login', function () {
    User::factory()->create(['email' => 'known@example.com', 'password' => 'right-password-1']);

    $wrong = $this->postJson('/api/auth/login', ['email' => 'known@example.com', 'password' => 'nope-nope-1'])->assertUnprocessable();
    $unknown = $this->postJson('/api/auth/login', ['email' => 'ghost@example.com', 'password' => 'nope-nope-1'])->assertUnprocessable();

    expect($wrong->json('errors'))->toBe($unknown->json('errors'));
});

it('logs in and issues an expiring token', function () {
    User::factory()->create(['email' => 'ops@example.com', 'password' => 'right-password-1']);

    $response = $this->postJson('/api/auth/login', ['email' => 'ops@example.com', 'password' => 'right-password-1'])->assertOk();

    expect($response->json('expires_at'))->not->toBeNull();
    $this->getJson('/api/me', ['Authorization' => 'Bearer '.$response->json('token')])->assertOk();
});

it('rate-limits login attempts per account even across IPs', function () {
    User::factory()->create(['email' => 'target@example.com']);

    foreach (range(1, 5) as $i) {
        $this->withServerVariables(['REMOTE_ADDR' => "203.0.113.{$i}"])
            ->postJson('/api/auth/login', ['email' => 'target@example.com', 'password' => 'guess-'.$i])
            ->assertUnprocessable();
    }

    $this->withServerVariables(['REMOTE_ADDR' => '203.0.113.99'])
        ->postJson('/api/auth/login', ['email' => 'target@example.com', 'password' => 'guess-6'])
        ->assertTooManyRequests();
});

it('rate-limits login attempts per IP across accounts', function () {
    foreach (range(1, 20) as $i) {
        $this->postJson('/api/auth/login', ['email' => "user{$i}@example.com", 'password' => 'x'])->assertUnprocessable();
    }

    $this->postJson('/api/auth/login', ['email' => 'user21@example.com', 'password' => 'x'])->assertTooManyRequests();
});

it('rejects expired tokens', function () {
    $user = User::factory()->create();
    $token = $user->createToken('old', ['*'], now()->subMinute())->plainTextToken;

    $this->getJson('/api/me', ['Authorization' => "Bearer {$token}"])->assertUnauthorized();
});

it('revokes the token on logout', function () {
    ['headers' => $headers] = orgWithMember();

    $this->postJson('/api/auth/logout', [], $headers)->assertNoContent();
    $this->app['auth']->forgetGuards();

    $this->getJson('/api/me', $headers)->assertUnauthorized();
});

describe('invitations', function () {
    beforeEach(function () {
        ['org' => $this->org, 'headers' => $this->ownerHeaders] = orgWithMember(Role::Owner);
    });

    it('stores only a hash of the invitation token', function () {
        $link = $this->postJson("/api/orgs/{$this->org->slug}/invitations", ['email' => 'new@example.com', 'role' => 'member'], $this->ownerHeaders)
            ->assertCreated()->json('data.link');

        $token = Str::after($link, 'token=');
        $invitation = Invitation::withoutTenancy()->firstOrFail();

        expect(strlen($token))->toBe(64)
            ->and($invitation->token_hash)->toBe(hash('sha256', $token))
            ->and($invitation->token_hash)->not->toBe($token);
    });

    it('lets the invited email join once', function () {
        $link = $this->postJson("/api/orgs/{$this->org->slug}/invitations", ['email' => 'new@example.com', 'role' => 'admin'], $this->ownerHeaders)->json('data.link');
        $token = Str::after($link, 'token=');

        $invitee = User::factory()->create(['email' => 'new@example.com']);
        $headers = ['Authorization' => 'Bearer '.$invitee->createToken('t')->plainTextToken];

        $this->postJson('/api/invitations/accept', ['token' => $token], $headers)->assertOk()->assertJsonPath('data.slug', $this->org->slug);
        $this->postJson('/api/invitations/accept', ['token' => $token], $headers)->assertNotFound();

        expect(Membership::query()->where('user_id', $invitee->id)->first()->role)->toBe(Role::Admin);
    });

    it('refuses an invitation used by a different email', function () {
        $link = $this->postJson("/api/orgs/{$this->org->slug}/invitations", ['email' => 'new@example.com', 'role' => 'member'], $this->ownerHeaders)->json('data.link');

        $intruder = User::factory()->create(['email' => 'intruder@example.com']);

        $this->postJson('/api/invitations/accept', ['token' => Str::after($link, 'token=')], ['Authorization' => 'Bearer '.$intruder->createToken('t')->plainTextToken])
            ->assertNotFound();

        expect(Membership::query()->where('user_id', $intruder->id)->exists())->toBeFalse();
    });

    it('refuses an expired invitation', function () {
        $link = $this->postJson("/api/orgs/{$this->org->slug}/invitations", ['email' => 'late@example.com', 'role' => 'member'], $this->ownerHeaders)->json('data.link');
        Invitation::withoutTenancy()->update(['expires_at' => now()->subMinute()]);

        $late = User::factory()->create(['email' => 'late@example.com']);

        $this->postJson('/api/invitations/accept', ['token' => Str::after($link, 'token=')], ['Authorization' => 'Bearer '.$late->createToken('t')->plainTextToken])
            ->assertNotFound();
    });

    it('rate-limits invitation token guesses', function () {
        $user = User::factory()->create();
        $headers = ['Authorization' => 'Bearer '.$user->createToken('t')->plainTextToken];

        foreach (range(1, 5) as $i) {
            $this->postJson('/api/invitations/accept', ['token' => Str::random(64)], $headers)->assertNotFound();
        }

        $this->postJson('/api/invitations/accept', ['token' => Str::random(64)], $headers)->assertTooManyRequests();
    });

    it('keeps at least one owner', function () {
        $owner = Membership::query()->where('organization_id', $this->org->id)->firstOrFail();

        $this->patchJson("/api/orgs/{$this->org->slug}/members/{$owner->id}", ['role' => 'member'], $this->ownerHeaders)->assertUnprocessable();
        $this->deleteJson("/api/orgs/{$this->org->slug}/members/{$owner->id}", [], $this->ownerHeaders)->assertUnprocessable();
    });
});

it('gives a new organisation a unique slug', function () {
    Organization::factory()->create(['slug' => 'acme']);

    $slug = $this->postJson('/api/auth/register', [
        'name' => 'B', 'email' => 'b@example.com', 'password' => 'long enough pw', 'organization_name' => 'Acme',
    ])->assertCreated()->json('organization.slug');

    expect($slug)->toStartWith('acme-')->not->toBe('acme');
});
