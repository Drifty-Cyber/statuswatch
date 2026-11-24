<?php

use App\Alerts\AlertDispatcher;
use App\Jobs\SendAlert;
use App\Mail\IncidentAlert;
use App\Models\AlertChannel;
use App\Models\AlertDelivery;
use App\Models\Incident;
use App\Models\Role;
use Illuminate\Http\Client\Request;
use Illuminate\Http\Client\RequestException;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;

const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX';

beforeEach(function () {
    Mail::fake();
    Http::preventStrayRequests();
    ['org' => $this->org, 'headers' => $this->headers] = orgWithMember(Role::Admin);
    $this->base = "/api/orgs/{$this->org->slug}/alert-channels";
    $this->incident = asTenant($this->org, fn () => Incident::create([
        'title' => 'API <b>down</b> & out', 'status' => 'investigating', 'impact' => 'major', 'source' => 'manual', 'started_at' => now(),
    ]));
});

function channel(string $type, array $config, bool $enabled = true): AlertChannel
{
    return asTenant(test()->org, fn () => AlertChannel::create(['type' => $type, 'name' => $type, 'config' => $config, 'enabled' => $enabled]));
}

function notify(string $event = 'opened'): int
{
    return asTenant(test()->org, fn () => app(AlertDispatcher::class)->notify(test()->incident, $event));
}

it('delivers each event to each channel exactly once', function () {
    channel('email', ['email' => 'ops@example.com']);

    expect(notify())->toBe(1)->and(notify())->toBe(0);

    Mail::assertSent(IncidentAlert::class, 1);
    expect(AlertDelivery::withoutTenancy()->count())->toBe(1)
        ->and(AlertDelivery::withoutTenancy()->sole()->status)->toBe('sent');
});

it('skips disabled channels', function () {
    channel('email', ['email' => 'ops@example.com'], enabled: false);

    expect(notify())->toBe(0);
    Mail::assertNothingSent();
});

it('logs Slack alerts locally without leaking the webhook URL', function () {
    Log::spy();
    channel('slack', ['webhook_url' => SLACK_URL]);

    notify();

    Log::shouldHaveReceived('info')->withArgs(function ($message, $context = []) {
        return $message === 'Slack alert (log driver)'
            && ! str_contains(json_encode($context), 'hooks.slack.com')
            && str_contains($context['payload']['text'], 'API &lt;b&gt;down&lt;/b&gt; &amp; out');
    })->once();
    Http::assertNothingSent();
});

it('posts to Slack when the http driver is enabled', function () {
    config(['statuswatch.alerts.slack_driver' => 'http']);
    Http::fake([SLACK_URL => Http::response('ok')]);
    channel('slack', ['webhook_url' => SLACK_URL]);

    notify('resolved');

    Http::assertSent(fn (Request $r) => $r->url() === SLACK_URL && str_starts_with($r['text'], ':large_green_circle:'));
});

it('records failures and marks the delivery failed after the last attempt', function () {
    config(['statuswatch.alerts.slack_driver' => 'http']);
    Http::fake([SLACK_URL => Http::response('nope', 500)]);
    $channel = channel('slack', ['webhook_url' => SLACK_URL]);
    $delivery = asTenant($this->org, fn () => AlertDelivery::create(['alert_channel_id' => $channel->id, 'incident_id' => $this->incident->id, 'event' => 'opened']));

    $job = new SendAlert($delivery->id);
    expect(fn () => app()->call([$job, 'handle']))->toThrow(RequestException::class);
    $job->failed(null);

    $delivery = AlertDelivery::withoutTenancy()->find($delivery->id);
    expect($delivery->status)->toBe('failed')
        ->and($delivery->attempts)->toBe(1)
        ->and($delivery->last_error)->toContain('RequestException');
});

it('only accepts Slack webhook URLs', function (string $url) {
    $this->postJson($this->base, ['type' => 'slack', 'name' => 'x', 'webhook_url' => $url], $this->headers)
        ->assertUnprocessable()->assertJsonValidationErrors('webhook_url');
})->with([
    'http://169.254.169.254/latest/meta-data',
    'https://hooks.slack.com.evil.example/services/T000/B000/XXXX',
    'https://evil.example/hooks.slack.com/services/T000/B000/XXXX',
    'http://hooks.slack.com/services/T000/B000/XXXXXXXXXX',
    'https://hooks.slack.com/services/../../admin',
]);

it('encrypts webhook URLs at rest and never returns them', function () {
    $response = $this->postJson($this->base, ['type' => 'slack', 'name' => 'Team', 'webhook_url' => SLACK_URL], $this->headers)->assertCreated();

    expect($response->json('data.target'))->not->toContain('T000')
        ->and(DB::table('alert_channels')->value('config'))->not->toContain('hooks.slack.com');

    $this->getJson($this->base, $this->headers)->assertOk()->assertDontSee('XXXXXXXXXXXXXXXX');
});

it('sends a test alert and rate-limits it', function () {
    $channel = channel('email', ['email' => 'ops@example.com']);

    foreach (range(1, 3) as $i) {
        $this->postJson("{$this->base}/{$channel->id}/test", [], $this->headers)->assertOk();
    }
    $this->postJson("{$this->base}/{$channel->id}/test", [], $this->headers)->assertTooManyRequests();
});

it('forbids members from managing channels', function () {
    ['headers' => $member] = orgWithMember(Role::Member, $this->org);

    $this->getJson($this->base, $member)->assertOk();
    $this->postJson($this->base, ['type' => 'email', 'name' => 'x', 'email' => 'a@example.com'], $member)->assertForbidden();
});
