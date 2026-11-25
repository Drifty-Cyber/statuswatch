<?php

namespace App\Http\Controllers;

use App\Models\Incident;
use App\Models\Monitor;
use App\Monitoring\Stats;
use Illuminate\Http\JsonResponse;

class DashboardController extends Controller
{
    public function __construct(private readonly Stats $stats) {}

    public function __invoke(): JsonResponse
    {
        $monitors = Monitor::query()->orderBy('name')->get();
        $ids = $monitors->pluck('id')->all();
        $day = $this->stats->uptimeSince($ids, now()->subDay());
        $month = $this->stats->uptimeSince($ids, now()->subDays(30));

        $counts = ['up' => 0, 'down' => 0, 'pending' => 0, 'paused' => 0];
        foreach ($monitors as $m) {
            $counts[$m->is_paused ? 'paused' : $m->status]++;
        }

        $totalChecks = array_sum(array_column($day, 'checks'));
        $weightedUptime = $totalChecks > 0
            ? round(array_sum(array_map(fn ($r) => $r['uptime'] * $r['checks'], array_filter($day, fn ($r) => $r['uptime'] !== null))) / $totalChecks, 3)
            : null;

        $open = Incident::query()->with('monitor:id,name')->whereNull('resolved_at')->orderByDesc('started_at')->limit(20)->get();

        return response()->json(['data' => [
            'counts' => $counts,
            'uptime_24h' => $weightedUptime,
            'checks_24h' => $totalChecks,
            'open_incidents' => $open->map(fn (Incident $i) => [
                'id' => $i->id,
                'title' => $i->title,
                'impact' => $i->impact,
                'status' => $i->status,
                'started_at' => $i->started_at->toIso8601String(),
                'monitor' => $i->monitor?->name,
            ]),
            'monitors' => $monitors->map(fn (Monitor $m) => [
                'id' => $m->id,
                'name' => $m->name,
                'type' => $m->type,
                'status' => $m->is_paused ? 'paused' : $m->status,
                'is_flapping' => $m->is_flapping,
                'last_response_ms' => $m->last_response_ms,
                'last_checked_at' => $m->last_checked_at?->toIso8601String(),
                'uptime_24h' => $day[$m->id]['uptime'] ?? null,
                'uptime_30d' => $month[$m->id]['uptime'] ?? null,
                'avg_ms_24h' => $day[$m->id]['avg_ms'] ?? null,
            ]),
        ]]);
    }
}
