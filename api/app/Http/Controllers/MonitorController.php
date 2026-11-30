<?php

namespace App\Http\Controllers;

use App\Jobs\RunCheck;
use App\Models\Monitor;
use App\Monitoring\Stats;
use App\Support\Net\BlockedTarget;
use App\Support\Net\TargetGuard;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Validator;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class MonitorController extends Controller
{
    public function __construct(private readonly TargetGuard $guard, private readonly Stats $stats) {}

    public function index(): JsonResponse
    {
        $monitors = Monitor::query()->orderBy('name')->get();
        $uptime = $this->stats->uptimeSince($monitors->pluck('id')->all(), now()->subDay());

        return response()->json(['data' => $monitors->map(fn (Monitor $m) => $this->present($m) + [
            'uptime_24h' => $uptime[$m->id]['uptime'] ?? null,
            'avg_ms_24h' => $uptime[$m->id]['avg_ms'] ?? null,
        ])]);
    }

    public function show(Monitor $monitor): JsonResponse
    {
        $windows = [];
        foreach (['24h' => now()->subDay(), '7d' => now()->subDays(7), '30d' => now()->subDays(30)] as $key => $since) {
            $windows[$key] = $this->stats->uptimeSince([$monitor->id], $since)[$monitor->id]['uptime'] ?? null;
        }

        return response()->json(['data' => $this->present($monitor) + ['uptime' => $windows]]);
    }

    public function store(Request $request): JsonResponse
    {
        abort_if(Monitor::query()->count() >= (int) config('statuswatch.max_monitors_per_org'), 422, 'Monitor limit reached for this organisation.');

        $data = $this->validated($request);
        $monitor = Monitor::create($data);
        // Due straight away; the dispatcher then puts it on its grid.
        $monitor->forceFill(['next_check_at' => now()])->save();

        return response()->json(['data' => $this->present($monitor->refresh())], 201);
    }

    public function update(Request $request, Monitor $monitor): JsonResponse
    {
        $data = $this->validated($request, $monitor);
        $monitor->fill($data);

        if ($monitor->isDirty('interval_seconds')) {
            $monitor->jitter_offset_ms = Monitor::jitterFor($monitor->id, (int) $monitor->interval_seconds);
        }

        if ($monitor->isDirty(['type', 'url', 'host', 'port'])) {
            $monitor->next_check_at = now();
        }

        $monitor->save();

        return response()->json(['data' => $this->present($monitor)]);
    }

    public function destroy(Monitor $monitor): JsonResponse
    {
        $monitor->delete();

        return response()->json(null, 204);
    }

    public function pause(Monitor $monitor): JsonResponse
    {
        $monitor->forceFill(['is_paused' => true, 'claimed_until' => null])->save();

        return response()->json(['data' => $this->present($monitor)]);
    }

    public function resume(Monitor $monitor): JsonResponse
    {
        $monitor->forceFill(['is_paused' => false, 'next_check_at' => now()])->save();

        return response()->json(['data' => $this->present($monitor)]);
    }

    public function checkNow(Monitor $monitor): JsonResponse
    {
        abort_if($monitor->is_paused, 422, 'Resume the monitor before running a check.');

        RunCheck::dispatch($monitor->id)->onQueue((string) config('statuswatch.checks.queue'));

        return response()->json(['message' => 'Check queued.'], 202);
    }

    public function results(Request $request, Monitor $monitor): JsonResponse
    {
        $data = $request->validate(['range' => ['sometimes', Rule::in(['24h', '7d', '30d'])]]);

        return response()->json(['data' => $this->stats->series($monitor, $data['range'] ?? '24h')]);
    }

    /**
     * @return array<string, mixed>
     */
    private function validated(Request $request, ?Monitor $existing = null): array
    {
        $partial = $existing !== null;
        $type = $request->input('type', $existing?->type);

        $rules = [
            'name' => [$partial ? 'sometimes' : 'required', 'string', 'min:1', 'max:120'],
            'type' => [$partial ? 'sometimes' : 'required', Rule::in(Monitor::TYPES)],
            'interval_seconds' => ['sometimes', 'integer', Rule::in(Monitor::allowedIntervals())],
            'timeout_seconds' => ['sometimes', 'integer', 'min:1', 'max:25'],
            'failure_threshold' => ['sometimes', 'integer', 'min:1', 'max:10'],
            'recovery_threshold' => ['sometimes', 'integer', 'min:1', 'max:10'],
            'is_public' => ['sometimes', 'boolean'],
        ];

        if ($type === 'tcp') {
            $rules += [
                'host' => [$partial && $existing->type === 'tcp' ? 'sometimes' : 'required', 'string', 'max:253'],
                'port' => [$partial && $existing->type === 'tcp' ? 'sometimes' : 'required', 'integer', 'min:1', 'max:65535'],
            ];
        } else {
            $rules += [
                'url' => [$partial && $existing->type !== 'tcp' ? 'sometimes' : 'required', 'string', 'max:2048'],
                'method' => ['sometimes', Rule::in(['GET', 'HEAD'])],
                'expected_status_min' => ['sometimes', 'integer', 'min:100', 'max:599'],
                'expected_status_max' => ['sometimes', 'integer', 'min:100', 'max:599', 'gte:expected_status_min'],
            ];
        }

        if ($type === 'keyword') {
            $rules += [
                'keyword' => [$partial && $existing->type === 'keyword' ? 'sometimes' : 'required', 'string', 'min:1', 'max:200'],
                'keyword_mode' => ['sometimes', Rule::in(['present', 'absent'])],
            ];
        }

        $data = Validator::make($request->all(), $rules)->validate();

        $interval = (int) ($data['interval_seconds'] ?? $existing?->interval_seconds ?? 60);
        $timeout = (int) ($data['timeout_seconds'] ?? $existing?->timeout_seconds ?? 10);
        if ($timeout >= $interval) {
            throw ValidationException::withMessages(['timeout_seconds' => 'The timeout must be shorter than the interval.']);
        }

        // SSRF guard at save time; the runner checks again before every request (ADR 0005).
        try {
            if ($type === 'tcp') {
                $this->guard->vetHostPort((string) ($data['host'] ?? $existing?->host), (int) ($data['port'] ?? $existing?->port));
                $data += ['url' => null, 'keyword' => null, 'keyword_mode' => null];
            } else {
                $this->guard->vetUrl((string) ($data['url'] ?? $existing?->url));
                $data += ['host' => null, 'port' => null];
            }
        } catch (BlockedTarget $e) {
            throw ValidationException::withMessages([$type === 'tcp' ? 'host' : 'url' => $e->getMessage()]);
        }

        if ($type === 'keyword') {
            $data['keyword_mode'] ??= $existing?->keyword_mode ?? 'present';
        } elseif ($type === 'http') {
            $data += ['keyword' => null, 'keyword_mode' => null];
        }

        return $data;
    }

    /**
     * @return array<string, mixed>
     */
    private function present(Monitor $m): array
    {
        return [
            'id' => $m->id,
            'name' => $m->name,
            'type' => $m->type,
            'url' => $m->url,
            'host' => $m->host,
            'port' => $m->port,
            'method' => $m->method,
            'keyword' => $m->keyword,
            'keyword_mode' => $m->keyword_mode,
            'expected_status_min' => $m->expected_status_min,
            'expected_status_max' => $m->expected_status_max,
            'interval_seconds' => $m->interval_seconds,
            'timeout_seconds' => $m->timeout_seconds,
            'failure_threshold' => $m->failure_threshold,
            'recovery_threshold' => $m->recovery_threshold,
            'status' => $m->is_paused ? 'paused' : $m->status,
            'is_paused' => $m->is_paused,
            'is_public' => $m->is_public,
            'is_flapping' => $m->is_flapping,
            'last_checked_at' => $m->last_checked_at?->toIso8601String(),
            'last_response_ms' => $m->last_response_ms,
            'last_error' => $m->last_error,
            'next_check_at' => $m->next_check_at?->toIso8601String(),
        ];
    }
}
