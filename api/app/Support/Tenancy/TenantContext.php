<?php

namespace App\Support\Tenancy;

use App\Models\Membership;
use App\Models\Organization;

/**
 * The organisation the current request (or job) is acting in and, for requests,
 * the signed-in user's membership. A scoped singleton, reset between requests
 * and queued jobs. Set by the ResolveTenant middleware or by run() in jobs.
 */
class TenantContext
{
    private ?Organization $organization = null;

    private ?Membership $membership = null;

    public function set(Organization $organization, ?Membership $membership = null): void
    {
        $this->organization = $organization;
        $this->membership = $membership;
    }

    public function clear(): void
    {
        $this->organization = null;
        $this->membership = null;
    }

    public function has(): bool
    {
        return $this->organization !== null;
    }

    public function organization(): Organization
    {
        return $this->organization ?? throw new MissingTenantContext;
    }

    public function membership(): Membership
    {
        return $this->membership ?? throw new MissingTenantContext('No member is acting in this context.');
    }

    public function id(): int
    {
        return (int) $this->organization()->getKey();
    }

    /**
     * Run a callback inside an organisation's context, restoring the previous one afterwards.
     *
     * @template T
     *
     * @param  callable(): T  $callback
     * @return T
     */
    public function run(Organization $organization, callable $callback): mixed
    {
        [$previousOrganization, $previousMembership] = [$this->organization, $this->membership];
        [$this->organization, $this->membership] = [$organization, null];

        try {
            return $callback();
        } finally {
            [$this->organization, $this->membership] = [$previousOrganization, $previousMembership];
        }
    }
}
