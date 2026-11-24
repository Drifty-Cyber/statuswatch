<?php

namespace App\Http\Controllers;

use App\Alerts\AlertDispatcher;
use App\Models\Incident;
use App\Models\IncidentUpdate;
use App\Support\Tenancy\TenantContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\Rule;

class IncidentController extends Controller
{
    public function __construct(private readonly TenantContext $tenant, private readonly AlertDispatcher $alerts) {}

    public function index(Request $request): JsonResponse
    {
        $data = $request->validate(['state' => ['sometimes', Rule::in(['open', 'resolved', 'all'])]]);
        $state = $data['state'] ?? 'all';

        $incidents = Incident::query()
            ->with('monitor:id,name')
            ->when($state === 'open', fn ($q) => $q->whereNull('resolved_at'))
            ->when($state === 'resolved', fn ($q) => $q->whereNotNull('resolved_at'))
            ->orderByDesc('started_at')
            ->orderByDesc('id')
            ->paginate(50);

        return response()->json([
            'data' => $incidents->getCollection()->map(fn (Incident $i) => $this->present($i)),
            'meta' => ['current_page' => $incidents->currentPage(), 'last_page' => $incidents->lastPage(), 'total' => $incidents->total()],
        ]);
    }

    public function show(Incident $incident): JsonResponse
    {
        $incident->load(['monitor:id,name', 'updates']);

        return response()->json(['data' => $this->present($incident) + [
            'updates' => $incident->updates->map(fn (IncidentUpdate $u) => [
                'id' => $u->id,
                'status' => $u->status,
                'kind' => $u->kind,
                'message' => $u->message,
                'created_at' => $u->created_at?->toIso8601String(),
            ]),
        ]]);
    }

    /**
     * A manual incident, for problems checks cannot see (or to tell customers more).
     */
    public function store(Request $request): JsonResponse
    {
        $data = $request->validate([
            'title' => ['required', 'string', 'min:3', 'max:160'],
            'message' => ['required', 'string', 'min:1', 'max:5000'],
            'status' => ['sometimes', Rule::in(['investigating', 'identified', 'monitoring'])],
            'impact' => ['sometimes', Rule::in(Incident::IMPACTS)],
            'is_public' => ['sometimes', 'boolean'],
            // Only a monitor of this organisation can be linked.
            'monitor_id' => ['sometimes', 'nullable', 'integer', Rule::exists('monitors', 'id')->where('organization_id', $this->tenant->id())],
        ]);

        $incident = DB::transaction(function () use ($data, $request) {
            $incident = Incident::create([
                'monitor_id' => $data['monitor_id'] ?? null,
                'title' => $data['title'],
                'status' => $data['status'] ?? 'investigating',
                'impact' => $data['impact'] ?? 'minor',
                'source' => 'manual',
                'is_public' => $data['is_public'] ?? true,
                'started_at' => now(),
            ]);

            IncidentUpdate::create([
                'incident_id' => $incident->id,
                'status' => $incident->status,
                'kind' => 'opened',
                'message' => $data['message'],
                'created_by' => $request->user()->id,
            ]);

            return $incident;
        });

        $this->alerts->notify($incident, 'opened');

        return $this->show($incident)->setStatusCode(201);
    }

    public function addUpdate(Request $request, Incident $incident): JsonResponse
    {
        $data = $request->validate([
            'status' => ['required', Rule::in(Incident::STATUSES)],
            'message' => ['required', 'string', 'min:1', 'max:5000'],
        ]);

        abort_if(! $incident->isOpen(), 422, 'This incident is already resolved.');

        $resolving = $data['status'] === 'resolved';

        DB::transaction(function () use ($incident, $data, $request, $resolving) {
            $incident->update(['status' => $data['status'], 'resolved_at' => $resolving ? now() : null]);

            IncidentUpdate::create([
                'incident_id' => $incident->id,
                'status' => $data['status'],
                'kind' => $resolving ? 'resolved' : 'update',
                'message' => $data['message'],
                'created_by' => $request->user()->id,
            ]);
        });

        if ($resolving) {
            $this->alerts->notify($incident, 'resolved');
        }

        return $this->show($incident->refresh());
    }

    /**
     * @return array<string, mixed>
     */
    private function present(Incident $i): array
    {
        return [
            'id' => $i->id,
            'title' => $i->title,
            'status' => $i->status,
            'impact' => $i->impact,
            'source' => $i->source,
            'is_public' => $i->is_public,
            'monitor' => $i->monitor ? ['id' => $i->monitor->id, 'name' => $i->monitor->name] : null,
            'started_at' => $i->started_at->toIso8601String(),
            'resolved_at' => $i->resolved_at?->toIso8601String(),
            'duration_seconds' => (int) $i->started_at->diffInSeconds($i->resolved_at ?? now(), true),
        ];
    }
}
