<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;

class CheckRollup extends Model
{
    use BelongsToOrganization;

    public $timestamps = false;

    protected $fillable = ['monitor_id', 'organization_id', 'period', 'bucket_start', 'checks', 'failures', 'total_ms', 'avg_ms', 'max_ms'];

    protected function casts(): array
    {
        return ['bucket_start' => 'immutable_datetime'];
    }
}
