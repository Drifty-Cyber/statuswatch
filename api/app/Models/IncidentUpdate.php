<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;

class IncidentUpdate extends Model
{
    use BelongsToOrganization;

    protected $fillable = ['incident_id', 'organization_id', 'status', 'kind', 'message', 'created_by'];
}
