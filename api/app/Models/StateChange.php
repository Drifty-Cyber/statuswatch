<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;

class StateChange extends Model
{
    use BelongsToOrganization;

    public $timestamps = false;

    protected $fillable = ['monitor_id', 'organization_id', 'from_status', 'to_status', 'changed_at'];

    protected function casts(): array
    {
        return ['changed_at' => 'immutable_datetime'];
    }
}
