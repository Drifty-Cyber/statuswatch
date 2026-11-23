<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use DateTimeInterface;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;

class MaintenanceWindow extends Model
{
    use BelongsToOrganization;

    protected $fillable = ['organization_id', 'title', 'description', 'starts_at', 'ends_at'];

    protected function casts(): array
    {
        return [
            'starts_at' => 'immutable_datetime',
            'ends_at' => 'immutable_datetime',
        ];
    }

    /**
     * @return BelongsToMany<Monitor, $this>
     */
    public function monitors(): BelongsToMany
    {
        return $this->belongsToMany(Monitor::class);
    }

    /**
     * @param  Builder<MaintenanceWindow>  $query
     */
    public function scopeActiveAt(Builder $query, DateTimeInterface $at): void
    {
        $query->where('starts_at', '<=', $at)->where('ends_at', '>', $at);
    }

    public static function covers(Monitor $monitor, DateTimeInterface $at): bool
    {
        return self::withoutTenancy()
            ->where('organization_id', $monitor->organization_id)
            ->where('starts_at', '<=', $at)
            ->where('ends_at', '>', $at)
            ->whereHas('monitors', fn ($q) => $q->withoutGlobalScopes()->where('monitors.id', $monitor->id))
            ->exists();
    }
}
