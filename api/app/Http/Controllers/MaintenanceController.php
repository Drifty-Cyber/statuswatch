<?php

namespace App\Http\Controllers;

use App\Models\MaintenanceWindow;
use App\Support\Tenancy\TenantContext;
use Carbon\CarbonImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class MaintenanceController extends Controller
{
    private const MAX_DAYS = 7;

    public function __construct(private readonly TenantContext $tenant) {}

    public function index(): JsonResponse
    {
        $windows = MaintenanceWindow::query()
            ->with('monitors:id,name')
            ->where('ends_at', '>', now()->subDays(30))
            ->orderByDesc('starts_at')
            ->get();

        return response()->json(['data' => $windows->map(fn ($w) => $this->present($w))]);
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->validated($request);

        $window = DB::transaction(function () use ($data) {
            $window = MaintenanceWindow::create(collect($data)->except('monitor_ids')->all());
            $window->monitors()->sync($data['monitor_ids']);

            return $window;
        });

        return response()->json(['data' => $this->present($window->load('monitors:id,name'))], 201);
    }

    public function update(Request $request, MaintenanceWindow $maintenance): JsonResponse
    {
        $data = $this->validated($request, $maintenance);

        DB::transaction(function () use ($maintenance, $data) {
            $maintenance->update(collect($data)->except('monitor_ids')->all());
            if (array_key_exists('monitor_ids', $data)) {
                $maintenance->monitors()->sync($data['monitor_ids']);
            }
        });

        return response()->json(['data' => $this->present($maintenance->load('monitors:id,name'))]);
    }

    public function destroy(MaintenanceWindow $maintenance): JsonResponse
    {
        $maintenance->delete();

        return response()->json(null, 204);
    }

    /**
     * @return array<string, mixed>
     */
    private function validated(Request $request, ?MaintenanceWindow $existing = null): array
    {
        $required = $existing ? 'sometimes' : 'required';

        $data = $request->validate([
            'title' => [$required, 'string', 'min:3', 'max:160'],
            'description' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'starts_at' => [$required, 'date'],
            'ends_at' => [$required, 'date'],
            'monitor_ids' => [$required, 'array', 'min:1', 'max:200'],
            // Each id must belong to this organisation.
            'monitor_ids.*' => ['integer', 'distinct', Rule::exists('monitors', 'id')->where('organization_id', $this->tenant->id())],
        ]);

        $starts = CarbonImmutable::parse($data['starts_at'] ?? $existing?->starts_at)->utc();
        $ends = CarbonImmutable::parse($data['ends_at'] ?? $existing?->ends_at)->utc();

        if ($ends->lessThanOrEqualTo($starts)) {
            throw ValidationException::withMessages(['ends_at' => 'The window must end after it starts.']);
        }
        if ($starts->diffInDays($ends) > self::MAX_DAYS) {
            throw ValidationException::withMessages(['ends_at' => 'A maintenance window can last at most '.self::MAX_DAYS.' days.']);
        }

        if (isset($data['starts_at'])) {
            $data['starts_at'] = $starts;
        }
        if (isset($data['ends_at'])) {
            $data['ends_at'] = $ends;
        }

        return $data;
    }

    /**
     * @return array<string, mixed>
     */
    private function present(MaintenanceWindow $w): array
    {
        $now = now();

        return [
            'id' => $w->id,
            'title' => $w->title,
            'description' => $w->description,
            'starts_at' => $w->starts_at->toIso8601String(),
            'ends_at' => $w->ends_at->toIso8601String(),
            'state' => $w->ends_at->lessThanOrEqualTo($now) ? 'completed' : ($w->starts_at->lessThanOrEqualTo($now) ? 'in_progress' : 'scheduled'),
            'monitors' => $w->monitors->map(fn ($m) => ['id' => $m->id, 'name' => $m->name])->values(),
        ];
    }
}
