<?php

namespace App\Http\Controllers;

use App\Alerts\AlertSender;
use App\Models\AlertChannel;
use App\Support\Tenancy\TenantContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;
use Throwable;

class AlertChannelController extends Controller
{
    private const MAX_CHANNELS = 20;

    public function __construct(private readonly TenantContext $tenant, private readonly AlertSender $sender) {}

    public function index(): JsonResponse
    {
        return response()->json(['data' => AlertChannel::query()->orderBy('id')->get()->map(fn ($c) => $this->present($c))]);
    }

    public function store(Request $request): JsonResponse
    {
        abort_if(AlertChannel::query()->count() >= self::MAX_CHANNELS, 422, 'Alert channel limit reached.');

        $data = $request->validate([
            'type' => ['required', Rule::in(AlertChannel::TYPES)],
            'name' => ['required', 'string', 'min:1', 'max:120'],
            'enabled' => ['sometimes', 'boolean'],
        ]);

        $channel = AlertChannel::create($data + ['config' => $this->config($request, $data['type'])]);

        return response()->json(['data' => $this->present($channel)], 201);
    }

    public function update(Request $request, AlertChannel $channel): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'min:1', 'max:120'],
            'enabled' => ['sometimes', 'boolean'],
        ]);

        if ($request->hasAny(['email', 'webhook_url'])) {
            $data['config'] = $this->config($request, $channel->type);
        }

        $channel->update($data);

        return response()->json(['data' => $this->present($channel)]);
    }

    public function destroy(AlertChannel $channel): JsonResponse
    {
        $channel->delete();

        return response()->json(null, 204);
    }

    public function test(AlertChannel $channel): JsonResponse
    {
        try {
            $this->sender->sendTest($channel, $this->tenant->organization());
        } catch (Throwable $e) {
            report($e);

            return response()->json(['message' => 'The test alert could not be delivered.'], 502);
        }

        return response()->json(['message' => 'Test alert sent.']);
    }

    /**
     * @return array<string, string>
     */
    private function config(Request $request, string $type): array
    {
        if ($type === 'email') {
            $email = $request->validate(['email' => ['required', 'string', 'email:rfc', 'max:254']])['email'];

            return ['email' => strtolower(trim($email))];
        }

        $url = $request->validate(['webhook_url' => ['required', 'string', 'max:300']])['webhook_url'];

        // Only Slack's own host: a webhook URL must never become an SSRF channel (ADR 0008).
        if (! AlertSender::isSlackWebhook($url)) {
            throw ValidationException::withMessages(['webhook_url' => 'Enter a Slack incoming webhook URL (https://hooks.slack.com/services/...).']);
        }

        return ['webhook_url' => $url];
    }

    /**
     * @return array<string, mixed>
     */
    private function present(AlertChannel $c): array
    {
        return [
            'id' => $c->id,
            'type' => $c->type,
            'name' => $c->name,
            'enabled' => $c->enabled,
            // The webhook URL is a secret: never sent back after it is saved.
            'target' => $c->maskedTarget(),
        ];
    }
}
