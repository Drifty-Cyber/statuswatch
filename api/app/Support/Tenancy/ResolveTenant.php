<?php

namespace App\Support\Tenancy;

use App\Models\Organization;
use App\Models\User;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

/**
 * Guards every /api/orgs/{organization}/* route. Runs after auth:sanctum.
 *
 * Unknown organisation and "not a member" both return 404, so a caller
 * cannot learn which organisation slugs exist (ADR 0003).
 */
class ResolveTenant
{
    public function __construct(private readonly TenantContext $tenant) {}

    public function handle(Request $request, Closure $next): Response
    {
        $route = $request->route();
        $slug = $route->parameter('organization');

        $organization = is_string($slug) && preg_match('/^[a-z0-9-]{1,60}$/', $slug)
            ? Organization::query()->where('slug', $slug)->first()
            : null;

        /** @var User $user */
        $user = $request->user();

        $membership = $organization ? $user->memberships()->where('organization_id', $organization->id)->first() : null;

        if ($membership === null) {
            throw new NotFoundHttpException;
        }

        $this->tenant->set($organization, $membership->setRelation('organization', $organization));
        $route->forgetParameter('organization');

        return $next($request);
    }
}
