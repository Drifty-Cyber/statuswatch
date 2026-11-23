<?php

namespace App\Providers;

use App\Monitoring\NetworkProber;
use App\Monitoring\Prober;
use App\Support\Net\DnsResolver;
use App\Support\Net\Resolver;
use App\Support\Net\TargetGuard;
use App\Support\Tenancy\TenantContext;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->scoped(TenantContext::class);
        $this->app->bind(Resolver::class, DnsResolver::class);
        $this->app->bind(TargetGuard::class, fn ($app) => new TargetGuard(
            $app->make(Resolver::class),
            (bool) config('statuswatch.allow_private_networks'),
        ));
        $this->app->bind(Prober::class, NetworkProber::class);
    }

    public function boot(): void
    {
        $this->configureRateLimits();
    }

    private function configureRateLimits(): void
    {
        // Guessable endpoints are capped per IP and per account (email), so neither
        // a single IP nor a botnet aimed at one account gets unlimited attempts.
        RateLimiter::for('login', function (Request $request) {
            $email = strtolower(trim((string) $request->input('email')));

            return [
                Limit::perMinute(5)->by('login:email:'.sha1($email)),
                Limit::perMinute(20)->by('login:ip:'.$request->ip()),
                Limit::perHour(50)->by('login:email-hour:'.sha1($email)),
            ];
        });

        RateLimiter::for('register', fn (Request $request) => [
            Limit::perHour(10)->by('register:ip:'.$request->ip()),
        ]);

        RateLimiter::for('invitation-accept', function (Request $request) {
            return [
                Limit::perMinute(10)->by('invite-accept:ip:'.$request->ip()),
                Limit::perMinute(5)->by('invite-accept:user:'.($request->user()?->id ?? 'guest')),
            ];
        });

        RateLimiter::for('invitations', fn (Request $request) => [
            Limit::perHour(30)->by('invitations:user:'.$request->user()?->id),
        ]);

        RateLimiter::for('tenant-writes', fn (Request $request) => [
            Limit::perMinute(60)->by('writes:user:'.$request->user()?->id),
        ]);

        RateLimiter::for('check-now', fn (Request $request) => [
            Limit::perMinute(3)->by('check-now:'.(is_object($m = $request->route('monitor')) ? $m->getKey() : (string) $m)),
            Limit::perMinute(20)->by('check-now:user:'.$request->user()?->id),
        ]);

        RateLimiter::for('alert-test', fn (Request $request) => [
            Limit::perMinute(3)->by('alert-test:user:'.$request->user()?->id),
        ]);

        RateLimiter::for('api', fn (Request $request) => [
            Limit::perMinute(240)->by('api:'.($request->user()?->id ?? $request->ip())),
        ]);

        RateLimiter::for('status-page', fn (Request $request) => [
            Limit::perMinute(120)->by('status:ip:'.$request->ip()),
        ]);
    }
}
