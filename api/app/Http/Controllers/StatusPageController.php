<?php

namespace App\Http\Controllers;

use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Models\MaintenanceWindow;
use App\Models\Monitor;
use App\Models\Organization;
use App\Monitoring\Stats;
use App\Support\Tenancy\TenantContext;
use Carbon\CarbonImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Cache;

/**
 * The public status page. Anonymous, rate-limited, cached briefly, and built
 * from an allowlist of fields: no URLs, hosts, ports, errors or private rows.
 */
class StatusPageController extends Controller
{
    private const CACHE_SECONDS = 30;

    public function __construct(private readonly Stats $stats, private readonly TenantContext $tenant) {}

    public function __invoke(string $slug): JsonResponse
    {
        abort_unless(preg_match('/^[a-z0-9-]{1,60}$/', $slug) === 1, 404);

        $organization = Organization::query()->where('slug', $slug)->where('status_page_public', true)->first();
        abort_if($organization === null, 404);

        // Plain arrays only: the cache refuses to unserialize objects (cache.serializable_classes = false).
        $payload = Cache::remember(
            "status-page:{$organization->id}",
            self::CACHE_SECONDS,
            fn () => json_decode(json_encode($this->tenant->run($organization, fn () => $this->build($organization)), JSON_THROW_ON_ERROR), true),
        );

        return response()->json(['data' => $payload])->header('Cache-Control', 'public, max-age='.self::CACHE_SECONDS);
    }

    /**
     * @return array<string, mixed>
     */
    private function build(Organization $organization): array
    {
        $now = CarbonImmutable::now();
        $monitors = Monitor::query()->where('is_public', true)->orderBy('name')->get();
        $ids = $monitors->pluck('id')->all();
        $bars = $this->stats->dailyBars($ids, 90);
        $uptime90 = $this->stats->uptimeSince($ids, $now->subDays(90));

        $activeMaintenance = MaintenanceWindow::query()->with('monitors:id')->where('starts_at', '<=', $now)->where('ends_at', '>', $now)->get();
        $inMaintenance = $activeMaintenance->flatMap(fn ($w) => $w->monitors->pluck('id'))->map(fn ($id) => (int) $id)->unique()->all();

        $components = $monitors->map(function (Monitor $m) use ($bars, $uptime90, $inMaintenance) {
            $status = match (true) {
                $m->is_paused => 'unknown',
                in_array($m->id, $inMaintenance, true) => 'maintenance',
                $m->status === 'down' => 'down',
                $m->status === 'up' => 'up',
                default => 'unknown',
            };

            return [
                'id' => $m->id,
                'name' => $m->name,
                'status' => $status,
                'uptime_90d' => $uptime90[$m->id]['uptime'] ?? null,
                'days' => $bars[$m->id] ?? [],
            ];
        })->values();

        $openIncidents = Incident::query()->where('is_public', true)->whereNull('resolved_at')->orderByDesc('started_at')->get();
        $recentIncidents = Incident::query()->where('is_public', true)->whereNotNull('resolved_at')
            ->where('started_at', '>=', $now->subDays(14))->orderByDesc('started_at')->limit(20)->get();

        $statuses = $components->pluck('status');
        $overall = match (true) {
            $openIncidents->contains(fn ($i) => $i->impact === 'critical') || $statuses->filter(fn ($s) => $s === 'down')->count() > 1 => 'major_outage',
            $statuses->contains('down') || $openIncidents->isNotEmpty() => 'partial_outage',
            $statuses->contains('maintenance') => 'maintenance',
            default => 'operational',
        };

        $maintenance = MaintenanceWindow::query()->where('ends_at', '>', $now)->where('starts_at', '<', $now->addDays(14))
            ->orderBy('starts_at')->limit(10)->get()
            ->map(fn ($w) => [
                'title' => $w->title,
                'description' => $w->description,
                'starts_at' => $w->starts_at->toIso8601String(),
                'ends_at' => $w->ends_at->toIso8601String(),
                'in_progress' => $w->starts_at->lessThanOrEqualTo($now),
            ]);

        return [
            'name' => $organization->name,
            'title' => $organization->status_page_title ?: $organization->name,
            'overall' => $overall,
            'components' => $components,
            'active_incidents' => $openIncidents->map(fn ($i) => $this->incident($i)),
            'recent_incidents' => $recentIncidents->map(fn ($i) => $this->incident($i)),
            'maintenance' => $maintenance,
            'generated_at' => $now->toIso8601String(),
        ];
    }

    /**
     * @return array<string, mixed>
     */
    private function incident(Incident $i): array
    {
        return [
            'id' => $i->id,
            'title' => $i->title,
            'status' => $i->status,
            'impact' => $i->impact,
            'started_at' => $i->started_at->toIso8601String(),
            'resolved_at' => $i->resolved_at?->toIso8601String(),
            // Automatic entries can contain probe errors; only the public part of the timeline is shown.
            'updates' => $i->updates->map(fn (IncidentUpdate $u) => [
                'status' => $u->status,
                'message' => $u->kind === 'opened' && $i->source === 'auto' ? 'We are investigating degraded availability.' : $u->message,
                'created_at' => $u->created_at?->toIso8601String(),
            ])->values(),
        ];
    }
}
