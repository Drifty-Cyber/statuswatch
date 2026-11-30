<?php

namespace Database\Seeders;

use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Models\MaintenanceWindow;
use App\Models\Membership;
use App\Models\Monitor;
use App\Models\Organization;
use App\Models\Role;
use App\Models\User;
use App\Monitoring\Rollups;
use App\Support\Tenancy\TenantContext;
use Carbon\CarbonImmutable;
use Illuminate\Database\Seeder;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use RuntimeException;

/**
 * A demo organisation with 90 days of history, so the dashboard, charts and
 * status page have something to show. Local and testing environments only.
 *
 * The owner's password comes from DEMO_OWNER_PASSWORD (for example a value the host
 * generates) or is generated here with a CSPRNG. It is printed once locally and never
 * printed or logged in production. Nothing is hardcoded.
 * Monitors target the reserved example.* domains.
 */
class DemoSeeder extends Seeder
{
    public const SLUG = 'demo-co';

    public const EMAIL = 'demo@statuswatch.test';

    public function run(Rollups $rollups, TenantContext $tenant): void
    {
        $production = app()->environment('production');
        if ($production && ! config('statuswatch.demo.allow_in_production')) {
            throw new RuntimeException('The demo seeder refuses to run in production unless DEMO_SEED_IN_PRODUCTION=true.');
        }

        if (Organization::query()->where('slug', self::SLUG)->exists()) {
            $this->command?->warn('Demo organisation already exists; nothing to do.');

            return;
        }

        $configured = (string) config('statuswatch.demo.owner_password');
        $password = strlen($configured) >= 16 ? $configured : Str::password(20);
        $now = CarbonImmutable::now()->utc();

        $org = Organization::create(['name' => 'Demo Co', 'slug' => self::SLUG, 'status_page_title' => 'Demo Co status', 'status_page_public' => true]);
        $user = User::query()->firstOrCreate(['email' => self::EMAIL], ['name' => 'Demo Owner', 'password' => $password]);
        $user->forceFill(['password' => $password])->save();
        Membership::create(['organization_id' => $org->id, 'user_id' => $user->id, 'role' => Role::Owner]);

        $tenant->run($org, function () use ($org, $now) {
            $specs = [
                ['name' => 'Website', 'type' => 'http', 'url' => 'https://example.com/', 'uptime' => 0.999, 'ms' => 180, 'status' => 'up'],
                ['name' => 'API', 'type' => 'keyword', 'url' => 'https://example.org/health', 'keyword' => 'ok', 'uptime' => 0.995, 'ms' => 240, 'status' => 'up'],
                ['name' => 'Database proxy', 'type' => 'tcp', 'host' => 'example.net', 'port' => 443, 'uptime' => 0.98, 'ms' => 35, 'status' => 'down'],
                ['name' => 'Admin panel', 'type' => 'http', 'url' => 'https://example.com/admin', 'uptime' => 0.99, 'ms' => 300, 'status' => 'up', 'is_public' => false],
            ];

            mt_srand(42); // Deterministic demo data; not used for anything secret.

            foreach ($specs as $spec) {
                $monitor = Monitor::create(array_intersect_key($spec, array_flip(['name', 'type', 'url', 'host', 'port', 'keyword'])) + [
                    'interval_seconds' => 60,
                    'is_public' => $spec['is_public'] ?? true,
                    'keyword_mode' => isset($spec['keyword']) ? 'present' : null,
                ]);
                $monitor->forceFill(['status' => $spec['status'], 'last_checked_at' => $now, 'consecutive_failures' => $spec['status'] === 'down' ? 3 : 0])->save();
                $this->history($monitor, $org, $now, $spec['uptime'], $spec['ms']);
            }

            $db = Monitor::query()->where('name', 'Database proxy')->firstOrFail();
            $open = Incident::create(['monitor_id' => $db->id, 'title' => 'Database proxy is down', 'status' => 'investigating', 'impact' => 'major', 'source' => 'auto', 'started_at' => $now->subMinutes(12)]);
            IncidentUpdate::create(['incident_id' => $open->id, 'status' => 'investigating', 'kind' => 'opened', 'message' => 'Connection timed out after confirmation check.']);

            $past = Incident::create(['title' => 'Slow responses in EU', 'status' => 'resolved', 'impact' => 'minor', 'source' => 'manual', 'started_at' => $now->subDays(3)->setTime(14, 5), 'resolved_at' => $now->subDays(3)->setTime(15, 20)]);
            IncidentUpdate::create(['incident_id' => $past->id, 'status' => 'investigating', 'kind' => 'update', 'message' => 'Some requests from Europe are slower than usual.']);
            IncidentUpdate::create(['incident_id' => $past->id, 'status' => 'resolved', 'kind' => 'update', 'message' => 'A CDN route was fixed. Response times are back to normal.']);

            MaintenanceWindow::create(['title' => 'Database upgrade', 'description' => 'Short read-only period.', 'starts_at' => $now->addDays(2)->setTime(2, 0), 'ends_at' => $now->addDays(2)->setTime(3, 0)])
                ->monitors()->attach($db->id);
        });

        // Build the summaries the status page reads, then drop raw rows past retention, as production would.
        $rollups->run($now, trailingHours: 91 * 24, trailingDays: 92);
        $rollups->prune($now);

        $this->command?->info('Demo organisation created.');
        $this->command?->line('  Sign in: '.self::EMAIL);
        if ($production || $configured !== '') {
            $this->command?->line('  Password: the DEMO_OWNER_PASSWORD value, or reset it from a shell (never printed here).');
        } else {
            $this->command?->line('  Password (shown once): '.$password);
        }
        $this->command?->line('  Status page: /status/'.self::SLUG);
    }

    /**
     * One result every 30 minutes for 90 days, with occasional short outages.
     */
    private function history(Monitor $monitor, Organization $org, CarbonImmutable $now, float $uptime, int $ms): void
    {
        $rows = [];
        for ($t = $now->subDays(90); $t->lessThan($now); $t = $t->addMinutes(30)) {
            $ok = mt_rand() / mt_getrandmax() < $uptime;
            $rows[] = [
                'monitor_id' => $monitor->id,
                'organization_id' => $org->id,
                'checked_at' => $t,
                'ok' => $ok,
                'status_code' => $monitor->type === 'tcp' ? null : ($ok ? 200 : 503),
                'response_time_ms' => $ok ? (int) ($ms * (0.7 + mt_rand(0, 80) / 100)) : null,
                'error' => $ok ? null : 'Simulated outage',
                'is_confirmation' => false,
            ];

            if (count($rows) === 1000) {
                DB::table('check_results')->insert($rows);
                $rows = [];
            }
        }

        DB::table('check_results')->insert($rows);
    }
}
