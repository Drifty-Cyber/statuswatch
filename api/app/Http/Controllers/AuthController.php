<?php

namespace App\Http\Controllers;

use App\Models\Invitation;
use App\Models\Membership;
use App\Models\Organization;
use App\Models\Role;
use App\Models\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Str;
use Illuminate\Validation\Rules\Password;
use Illuminate\Validation\ValidationException;

class AuthController extends Controller
{
    public function register(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['required', 'string', 'max:120'],
            'email' => ['required', 'string', 'email:rfc', 'max:254'],
            'password' => ['required', 'string', Password::min(10)->max(128)],
            'organization_name' => ['required', 'string', 'min:2', 'max:120'],
        ]);

        $email = strtolower(trim($data['email']));

        if (User::query()->where('email', $email)->exists()) {
            throw ValidationException::withMessages(['email' => 'This email cannot be used. Try signing in instead.']);
        }

        [$user, $organization] = DB::transaction(function () use ($data, $email) {
            $user = User::create(['name' => $data['name'], 'email' => $email, 'password' => $data['password']]);
            $organization = Organization::create([
                'name' => $data['organization_name'],
                'slug' => $this->uniqueSlug($data['organization_name']),
                'status_page_title' => $data['organization_name'],
            ]);
            Membership::create(['organization_id' => $organization->id, 'user_id' => $user->id, 'role' => Role::Owner]);

            return [$user, $organization];
        });

        return response()->json($this->tokenResponse($user) + ['organization' => ['slug' => $organization->slug, 'name' => $organization->name]], 201);
    }

    public function login(Request $request): JsonResponse
    {
        $data = $request->validate([
            'email' => ['required', 'string', 'max:254'],
            'password' => ['required', 'string', 'max:128'],
        ]);

        $user = User::query()->where('email', strtolower(trim($data['email'])))->first();

        // Always run one hash check, so response time does not reveal which emails exist.
        $valid = Hash::check($data['password'], $user?->password ?? self::dummyHash());

        if (! $user || ! $valid) {
            throw ValidationException::withMessages(['email' => 'Email or password is incorrect.']);
        }

        return response()->json($this->tokenResponse($user));
    }

    public function logout(Request $request): JsonResponse
    {
        $request->user()->currentAccessToken()->delete();

        return response()->json(null, 204);
    }

    public function me(Request $request): JsonResponse
    {
        /** @var User $user */
        $user = $request->user();

        $organizations = $user->memberships()->with('organization')->get()->map(fn (Membership $m) => [
            'slug' => $m->organization->slug,
            'name' => $m->organization->name,
            'role' => $m->role->value,
        ]);

        return response()->json(['data' => [
            'id' => $user->id,
            'name' => $user->name,
            'email' => $user->email,
            'organizations' => $organizations,
        ]]);
    }

    /**
     * The signed-in user joins an organisation with a valid, unexpired invitation
     * addressed to their own email.
     */
    public function acceptInvitation(Request $request): JsonResponse
    {
        $data = $request->validate(['token' => ['required', 'string', 'size:64', 'regex:/^[A-Za-z0-9]+$/']]);

        /** @var User $user */
        $user = $request->user();

        $invitation = Invitation::withoutTenancy()->where('token_hash', hash('sha256', $data['token']))->first();

        if ($invitation === null || ! $invitation->isPending() || strtolower($invitation->email) !== strtolower($user->email)) {
            return response()->json(['message' => 'This invitation is invalid or has expired.'], 404);
        }

        $organization = DB::transaction(function () use ($invitation, $user) {
            $locked = Invitation::withoutTenancy()->lockForUpdate()->find($invitation->id);
            if ($locked->accepted_at !== null) {
                return null;
            }

            Membership::query()->firstOrCreate(
                ['organization_id' => $locked->organization_id, 'user_id' => $user->id],
                ['role' => $locked->role],
            );
            $locked->forceFill(['accepted_at' => now()])->save();

            return Organization::query()->find($locked->organization_id);
        });

        if ($organization === null) {
            return response()->json(['message' => 'This invitation is invalid or has expired.'], 404);
        }

        return response()->json(['data' => ['slug' => $organization->slug, 'name' => $organization->name]]);
    }

    /**
     * @return array{token: string, expires_at: string}
     */
    private function tokenResponse(User $user): array
    {
        $expiresAt = now()->addMinutes((int) config('sanctum.expiration'));
        $token = $user->createToken('web', ['*'], $expiresAt);

        return ['token' => $token->plainTextToken, 'expires_at' => $expiresAt->toIso8601String()];
    }

    /** Spends the same time on unknown emails as on wrong passwords. */
    private static function dummyHash(): string
    {
        static $hash = null;

        return $hash ??= Hash::make(Str::random(40));
    }

    private function uniqueSlug(string $name): string
    {
        $base = Str::limit(Str::slug($name), 40, '') ?: 'org';

        if (! Organization::query()->where('slug', $base)->exists() && ! in_array($base, ['app', 'api', 'admin', 'status', 'login'], true)) {
            return $base;
        }

        do {
            $slug = $base.'-'.strtolower(Str::random(5));
        } while (Organization::query()->where('slug', $slug)->exists());

        return $slug;
    }
}
