<?php

use App\Http\Middleware\RequireRole;
use App\Http\Middleware\SecurityHeaders;
use App\Http\Middleware\TrustWebProxy;
use App\Support\Tenancy\MissingTenantContext;
use App\Support\Tenancy\ResolveTenant;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;
use Illuminate\Routing\Middleware\SubstituteBindings;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware): void {
        $middleware->alias([
            'tenant' => ResolveTenant::class,
            'role' => RequireRole::class,
        ]);

        // Route-model binding uses tenant-scoped models, so the tenant must be
        // resolved first. Auth still runs before both.
        $middleware->prependToPriorityList(before: SubstituteBindings::class, prepend: ResolveTenant::class);

        $middleware->throttleApi('api');
        // Runs after TrustProxies and before any throttle, so rate limits see the vouched-for client IP.
        $middleware->append(TrustWebProxy::class);
        $middleware->append(SecurityHeaders::class);

        // Only the Next.js server talks to the API; trust its forwarded client IP for rate limits.
        $middleware->trustProxies(at: explode(',', (string) env('TRUSTED_PROXIES', '127.0.0.1,::1')));
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(
            fn (Request $request) => $request->is('api/*') || $request->expectsJson(),
        );
        $exceptions->dontFlash(['password', 'password_confirmation', 'token']);
        // A missing tenant context is a bug; never let it degrade into a cross-tenant query.
        $exceptions->report(fn (MissingTenantContext $e) => logger()->critical($e->getMessage()));
    })->create();
