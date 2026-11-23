<?php

namespace App\Monitoring;

use App\Alerts\AlertDispatcher;
use App\Jobs\RunCheck;
use App\Models\CheckResult;
use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Models\MaintenanceWindow;
use App\Models\Monitor;
use App\Models\StateChange;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\DB;

/**
 * Turns one probe result into stored history, monitor state, incidents and
 * alerts (ADR 0006). Must run inside the monitor's tenant context.
 */
class ResultProcessor
{
    public function __construct(private readonly AlertDispatcher $alerts) {}

    /**
     * @return array{status: string, confirmation_queued: bool, events: list<string>}
     */
    public function record(
        Monitor $monitor,
        ProbeResult $result,
        ?CarbonImmutable $scheduledFor,
        bool $isConfirmation,
        CarbonImmutable $at,
    ): array {
        $needsConfirmation = false;
        /** @var list<array{0: string, 1: Incident}> $events */
        $events = [];

        $status = DB::transaction(function () use ($monitor, $result, $scheduledFor, $isConfirmation, $at, &$needsConfirmation, &$events) {
            // Row lock: a scheduled check and a confirmation finishing together cannot race.
            $m = Monitor::query()->lockForUpdate()->findOrFail($monitor->id);

            CheckResult::create([
                'monitor_id' => $m->id,
                'checked_at' => $at,
                'scheduled_for' => $scheduledFor,
                'ok' => $result->ok,
                'status_code' => $result->statusCode,
                'response_time_ms' => $result->responseTimeMs,
                'error' => $result->error,
                'is_confirmation' => $isConfirmation,
            ]);

            $m->last_checked_at = $at;
            $m->last_response_ms = $result->responseTimeMs;
            $m->last_error = $result->ok ? null : $result->error;

            if (! $isConfirmation) {
                $m->claimed_until = null;
            }

            if ($result->ok) {
                $m->consecutive_successes++;
                $m->consecutive_failures = 0;
            } else {
                $m->consecutive_failures++;
                $m->consecutive_successes = 0;
            }

            $inMaintenance = MaintenanceWindow::covers($m, $at);

            if ($result->ok) {
                if ($m->status === 'pending') {
                    $this->transition($m, 'up', $at);
                } elseif ($m->status === 'down' && $m->consecutive_successes >= $m->recovery_threshold) {
                    $this->transition($m, 'up', $at);
                    $incident = $this->resolveIncident($m, $at, $result);
                    if ($incident) {
                        $events[] = ['resolved', $incident];
                    }
                }
            } elseif ($m->status !== 'down' && ! $inMaintenance) {
                if ($isConfirmation) {
                    $this->transition($m, 'down', $at);
                    $events[] = ['opened', $this->openIncident($m, $at, $result)];
                } elseif ($m->consecutive_failures >= $m->failure_threshold) {
                    $needsConfirmation = true;
                }
            }

            $events = $this->applyFlapping($m, $at, $events);
            $m->save();

            return $m->status;
        });

        if ($needsConfirmation) {
            RunCheck::dispatch($monitor->id, null, true)->onQueue((string) config('statuswatch.checks.queue'));
        }

        foreach ($events as [$event, $incident]) {
            $this->alerts->notify($incident, $event);
        }

        return [
            'status' => $status,
            'confirmation_queued' => $needsConfirmation,
            'events' => array_map(fn ($e) => $e[0], $events),
        ];
    }

    private function transition(Monitor $m, string $to, CarbonImmutable $at): void
    {
        $from = $m->status;
        $m->status = $to;

        // Pending -> up is the first result, not a real change; it does not count towards flapping.
        if ($from !== 'pending') {
            StateChange::create([
                'monitor_id' => $m->id,
                'from_status' => $from,
                'to_status' => $to,
                'changed_at' => $at,
            ]);
        }
    }

    private function openIncident(Monitor $m, CarbonImmutable $at, ProbeResult $result): Incident
    {
        $existing = Incident::query()->where('monitor_id', $m->id)->where('source', 'auto')->whereNull('resolved_at')->first();
        if ($existing) {
            return $existing;
        }

        $incident = Incident::create([
            'monitor_id' => $m->id,
            'title' => "{$m->name} is down",
            'status' => 'investigating',
            'impact' => 'major',
            'source' => 'auto',
            'is_public' => $m->is_public,
            'started_at' => $at,
        ]);

        IncidentUpdate::create([
            'incident_id' => $incident->id,
            'status' => 'investigating',
            'kind' => 'opened',
            'message' => 'Automatic checks failed and a confirmation check agreed: '.($result->error ?? 'check failed').'.',
        ]);

        return $incident;
    }

    private function resolveIncident(Monitor $m, CarbonImmutable $at, ProbeResult $result): ?Incident
    {
        $incident = Incident::query()->where('monitor_id', $m->id)->where('source', 'auto')->whereNull('resolved_at')->first();
        if ($incident === null) {
            return null;
        }

        $incident->update(['status' => 'resolved', 'resolved_at' => $at]);

        $minutes = max(1, (int) round($incident->started_at->diffInSeconds($at, true) / 60));

        IncidentUpdate::create([
            'incident_id' => $incident->id,
            'status' => 'resolved',
            'kind' => 'resolved',
            'message' => "Recovered after about {$minutes} min".($result->responseTimeMs !== null ? ", responding in {$result->responseTimeMs} ms" : '').'.',
        ]);

        return $incident;
    }

    /**
     * Nagios-style flap detection over a time window. Once flapping, open and
     * resolve alerts are suppressed until the monitor is quiet for a full window.
     *
     * @param  list<array{0: string, 1: Incident}>  $events
     * @return list<array{0: string, 1: Incident}>
     */
    private function applyFlapping(Monitor $m, CarbonImmutable $at, array $events): array
    {
        $window = (int) config('statuswatch.flapping.window_minutes');
        $since = $at->subMinutes($window);

        $changes = StateChange::query()
            ->where('monitor_id', $m->id)
            ->where('changed_at', '>', $since)
            ->count();

        if (! $m->is_flapping && $changes >= (int) config('statuswatch.flapping.threshold')) {
            $m->is_flapping = true;

            // The transition that tipped it over is replaced by a single "flapping" alert.
            $incident = $events !== [] ? end($events)[1] : null;
            $events = [];

            if ($incident) {
                IncidentUpdate::create([
                    'incident_id' => $incident->id,
                    'status' => $incident->status,
                    'kind' => 'flapping',
                    'message' => "This monitor changed state {$changes} times in {$window} minutes. Alerts are paused until it is stable.",
                ]);
                $events[] = ['flapping', $incident];
            }

            return $events;
        }

        if ($m->is_flapping) {
            if ($changes === 0) {
                $m->is_flapping = false;
            }

            // Still flapping: keep the timeline, drop the noise.
            return $m->is_flapping ? [] : $events;
        }

        return $events;
    }
}
