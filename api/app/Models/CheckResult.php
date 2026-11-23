<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;

class CheckResult extends Model
{
    use BelongsToOrganization;

    public $timestamps = false;

    protected $fillable = [
        'monitor_id', 'organization_id', 'checked_at', 'scheduled_for', 'ok', 'status_code',
        'response_time_ms', 'error', 'is_confirmation',
    ];

    protected function casts(): array
    {
        return [
            'ok' => 'boolean',
            'is_confirmation' => 'boolean',
            'checked_at' => 'immutable_datetime',
            'scheduled_for' => 'immutable_datetime',
        ];
    }
}
