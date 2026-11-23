<?php

namespace App\Http\Controllers;

use App\Models\Invitation;
use App\Models\Membership;
use App\Models\Role;
use App\Support\Tenancy\TenantContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Illuminate\Validation\Rule;

class TeamController extends Controller
{
    public function __construct(private readonly TenantContext $tenant) {}

    public function members(): JsonResponse
    {
        $members = Membership::query()
            ->where('organization_id', $this->tenant->id())
            ->with('user:id,name,email')
            ->orderBy('id')
            ->get()
            ->map(fn (Membership $m) => [
                'id' => $m->id,
                'name' => $m->user->name,
                'email' => $m->user->email,
                'role' => $m->role->value,
            ]);

        $invitations = Invitation::query()->whereNull('accepted_at')->where('expires_at', '>', now())->orderByDesc('id')->get()
            ->map(fn (Invitation $i) => ['id' => $i->id, 'email' => $i->email, 'role' => $i->role->value, 'expires_at' => $i->expires_at->toIso8601String()]);

        return response()->json(['data' => ['members' => $members, 'invitations' => $invitations]]);
    }

    public function updateMember(Request $request, int $membership): JsonResponse
    {
        $data = $request->validate(['role' => ['required', Rule::enum(Role::class)]]);
        $member = $this->findMember($membership);

        DB::transaction(function () use ($member, $data) {
            $this->guardLastOwner($member, Role::from($data['role']));
            $member->update(['role' => $data['role']]);
        });

        return response()->json(['data' => ['id' => $member->id, 'role' => $member->role->value]]);
    }

    public function removeMember(int $membership): JsonResponse
    {
        $member = $this->findMember($membership);

        DB::transaction(function () use ($member) {
            $this->guardLastOwner($member, null);
            $member->user->tokens()->delete();
            $member->delete();
        });

        return response()->json(null, 204);
    }

    public function invite(Request $request): JsonResponse
    {
        $data = $request->validate([
            'email' => ['required', 'string', 'email:rfc', 'max:254'],
            'role' => ['required', Rule::in([Role::Admin->value, Role::Member->value])],
        ]);

        $email = strtolower(trim($data['email']));

        if (Membership::query()->where('organization_id', $this->tenant->id())->whereHas('user', fn ($q) => $q->where('email', $email))->exists()) {
            return response()->json(['message' => 'This person is already a member.', 'errors' => ['email' => ['This person is already a member.']]], 422);
        }

        // 256 bits from a CSPRNG; only the hash is stored.
        $token = Str::random(64);

        $invitation = Invitation::create([
            'email' => $email,
            'role' => $data['role'],
            'token_hash' => hash('sha256', $token),
            'invited_by' => $request->user()->id,
            'expires_at' => now()->addDays((int) config('statuswatch.invitation_days')),
        ]);

        $link = rtrim((string) config('statuswatch.web_url'), '/').'/invite?token='.$token;

        // Email delivery is stubbed: the link is returned once, to the inviter, to share. The token is never logged.
        Log::info('Invitation created', ['organization' => $this->tenant->organization()->slug, 'invitation_id' => $invitation->id]);

        return response()->json(['data' => [
            'id' => $invitation->id,
            'email' => $invitation->email,
            'role' => $invitation->role->value,
            'expires_at' => $invitation->expires_at->toIso8601String(),
            'link' => $link,
        ]], 201);
    }

    public function revokeInvitation(Invitation $invitation): JsonResponse
    {
        $invitation->delete();

        return response()->json(null, 204);
    }

    private function findMember(int $id): Membership
    {
        return Membership::query()->where('organization_id', $this->tenant->id())->findOrFail($id);
    }

    private function guardLastOwner(Membership $member, ?Role $newRole): void
    {
        if ($member->role !== Role::Owner || $newRole === Role::Owner) {
            return;
        }

        $owners = Membership::query()
            ->where('organization_id', $this->tenant->id())
            ->where('role', Role::Owner->value)
            ->lockForUpdate()
            ->pluck('id')
            ->count();

        abort_if($owners <= 1, 422, 'An organisation must keep at least one owner.');
    }
}
