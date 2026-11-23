<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

class Incident extends Model
{
    use BelongsToOrganization;

    public const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'];

    public const IMPACTS = ['none', 'minor', 'major', 'critical'];

    protected $fillable = ['organization_id', 'monitor_id', 'title', 'status', 'impact', 'source', 'is_public', 'started_at', 'resolved_at'];

    protected function casts(): array
    {
        return [
            'is_public' => 'boolean',
            'started_at' => 'immutable_datetime',
            'resolved_at' => 'immutable_datetime',
        ];
    }

    /**
     * @return HasMany<IncidentUpdate, $this>
     */
    public function updates(): HasMany
    {
        return $this->hasMany(IncidentUpdate::class)->orderBy('created_at')->orderBy('id');
    }

    /**
     * @return BelongsTo<Monitor, $this>
     */
    public function monitor(): BelongsTo
    {
        return $this->belongsTo(Monitor::class);
    }

    public function isOpen(): bool
    {
        return $this->resolved_at === null;
    }
}
