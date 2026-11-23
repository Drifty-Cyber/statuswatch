<?php

namespace App\Http\Middleware;

use App\Models\Role;
use App\Support\Tenancy\TenantContext;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\AccessDeniedHttpException;

/**
 * role:admin or role:owner on tenant routes. Must run after ResolveTenant.
 */
class RequireRole
{
    public function __construct(private readonly TenantContext $tenant) {}

    public function handle(Request $request, Closure $next, string $role): Response
    {
        if (! $this->tenant->membership()->can(Role::from($role))) {
            throw new AccessDeniedHttpException('Your role does not allow this action.');
        }

        return $next($request);
    }
}
