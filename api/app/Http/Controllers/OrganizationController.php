<?php

namespace App\Http\Controllers;

use App\Support\Tenancy\TenantContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

class OrganizationController extends Controller
{
    public function __construct(private readonly TenantContext $tenant) {}

    public function show(): JsonResponse
    {
        return response()->json(['data' => $this->present()]);
    }

    public function update(Request $request): JsonResponse
    {
        $data = $request->validate([
            'name' => ['sometimes', 'string', 'min:2', 'max:120'],
            'status_page_title' => ['sometimes', 'nullable', 'string', 'max:120'],
            'status_page_public' => ['sometimes', 'boolean'],
        ]);

        $this->tenant->organization()->update($data);

        return response()->json(['data' => $this->present()]);
    }

    /**
     * @return array<string, mixed>
     */
    private function present(): array
    {
        $org = $this->tenant->organization();

        return [
            'slug' => $org->slug,
            'name' => $org->name,
            'status_page_title' => $org->status_page_title,
            'status_page_public' => $org->status_page_public,
            'role' => $this->tenant->membership()->role->value,
        ];
    }
}
