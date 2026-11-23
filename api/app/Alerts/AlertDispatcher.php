<?php

namespace App\Alerts;

use App\Jobs\SendAlert;
use App\Models\AlertChannel;
use App\Models\AlertDelivery;
use App\Models\Incident;

/**
 * Fans an incident event out to every enabled channel of its organisation.
 * One delivery row per (channel, incident, event), so a retried check or job
 * never sends the same alert twice (ADR 0008).
 */
class AlertDispatcher
{
    public const EVENTS = ['opened', 'resolved', 'flapping'];

    public function notify(Incident $incident, string $event): int
    {
        $queued = 0;

        $channels = AlertChannel::query()->where('enabled', true)->get();

        foreach ($channels as $channel) {
            $delivery = AlertDelivery::query()->createOrFirst(
                ['alert_channel_id' => $channel->id, 'incident_id' => $incident->id, 'event' => $event],
                ['status' => 'pending'],
            );

            if ($delivery->wasRecentlyCreated) {
                SendAlert::dispatch($delivery->id)->onQueue((string) config('statuswatch.alerts.queue'))->afterCommit();
                $queued++;
            }
        }

        return $queued;
    }
}
