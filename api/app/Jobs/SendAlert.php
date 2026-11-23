<?php

namespace App\Jobs;

use App\Alerts\AlertSender;
use App\Models\AlertDelivery;
use App\Models\Organization;
use App\Support\Tenancy\TenantContext;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Throwable;

class SendAlert implements ShouldQueue
{
    use Queueable;

    public int $tries = 3;

    /** @var list<int> */
    public array $backoff = [10, 60];

    public function __construct(public readonly int $deliveryId) {}

    public function handle(AlertSender $sender, TenantContext $tenant): void
    {
        $delivery = AlertDelivery::withoutTenancy()->find($this->deliveryId);

        if ($delivery === null || $delivery->status === 'sent') {
            return;
        }

        $organization = Organization::query()->findOrFail($delivery->organization_id);

        $tenant->run($organization, function () use ($delivery, $sender, $organization) {
            $delivery->increment('attempts');
            $channel = $delivery->channel;
            $incident = $delivery->incident()->with('monitor')->first();

            if ($channel === null || $incident === null || ! $channel->enabled) {
                $delivery->update(['status' => 'skipped']);

                return;
            }

            try {
                $sender->send($channel, $incident, $delivery->event, $organization);
            } catch (Throwable $e) {
                $delivery->update(['last_error' => mb_substr(class_basename($e).': '.$e->getMessage(), 0, 255)]);

                throw $e;
            }

            $delivery->update(['status' => 'sent', 'sent_at' => now(), 'last_error' => null]);
        });
    }

    public function failed(?Throwable $e): void
    {
        AlertDelivery::withoutTenancy()->whereKey($this->deliveryId)->update(['status' => 'failed']);
    }
}
