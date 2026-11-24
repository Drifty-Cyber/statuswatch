<?php

namespace App\Alerts;

use App\Mail\IncidentAlert;
use App\Models\AlertChannel;
use App\Models\Incident;
use App\Models\Organization;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;
use InvalidArgumentException;

class AlertSender
{
    public const SLACK_PREFIX = 'https://hooks.slack.com/services/';

    public function send(AlertChannel $channel, Incident $incident, string $event, Organization $organization): void
    {
        match ($channel->type) {
            'email' => Mail::to((string) $channel->config['email'])->send(new IncidentAlert($incident, $event, $organization)),
            'slack' => $this->slack((string) ($channel->config['webhook_url'] ?? ''), $this->slackPayload($incident, $event, $organization)),
            default => throw new InvalidArgumentException('Unknown channel type.'),
        };
    }

    public function sendTest(AlertChannel $channel, Organization $organization): void
    {
        $text = "Test alert from Statuswatch for {$organization->name}. If you can read this, the channel works.";

        match ($channel->type) {
            'email' => Mail::raw($text, fn ($m) => $m->to((string) $channel->config['email'])->subject('[TEST] Statuswatch alert channel')),
            'slack' => $this->slack((string) ($channel->config['webhook_url'] ?? ''), ['text' => str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], $text)]),
            default => throw new InvalidArgumentException('Unknown channel type.'),
        };
    }

    public static function isSlackWebhook(string $url): bool
    {
        return str_starts_with($url, self::SLACK_PREFIX)
            && preg_match('#^https://hooks\.slack\.com/services/[A-Za-z0-9/_-]{10,200}$#', $url) === 1;
    }

    /**
     * @param  array<string, mixed>  $payload
     */
    private function slack(string $url, array $payload): void
    {
        // Re-checked on every send: the only host the alert system ever calls is Slack's.
        if (! self::isSlackWebhook($url)) {
            throw new InvalidArgumentException('Slack webhook URL is not valid.');
        }

        if (config('statuswatch.alerts.slack_driver') !== 'http') {
            Log::info('Slack alert (log driver)', ['payload' => $payload]);

            return;
        }

        Http::timeout(5)->connectTimeout(3)->withOptions(['allow_redirects' => false])->post($url, $payload)->throw();
    }

    /**
     * @return array<string, mixed>
     */
    public function slackPayload(Incident $incident, string $event, Organization $organization): array
    {
        $emoji = match ($event) {
            'opened' => ':red_circle:',
            'resolved' => ':large_green_circle:',
            default => ':warning:',
        };

        $text = match ($event) {
            'opened' => "{$incident->title}",
            'resolved' => "Resolved: {$incident->title}",
            default => "Flapping: {$incident->title}. Alerts paused until it is stable.",
        };

        // Slack mrkdwn treats <, > and & as control characters.
        $safe = str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], "{$emoji} [{$organization->name}] {$text}");

        return ['text' => $safe];
    }
}
