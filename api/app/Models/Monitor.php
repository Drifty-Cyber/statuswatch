<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Database\Factories\MonitorFactory;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;

class Monitor extends Model
{
    use BelongsToOrganization;

    /** @use HasFactory<MonitorFactory> */
    use HasFactory;

    public const TYPES = ['http', 'keyword', 'tcp'];

    public const INTERVALS = [30, 60];

    /**
     * Intervals allowed on this deployment (MONITOR_MIN_INTERVAL_SECONDS raises the floor).
     *
     * @return list<int>
     */
    public static function allowedIntervals(): array
    {
        $min = (int) config('statuswatch.min_interval_seconds');
        $allowed = array_values(array_filter(self::INTERVALS, fn (int $i) => $i >= $min));

        return $allowed === [] ? [max(self::INTERVALS)] : $allowed;
    }

    protected $fillable = [
        'organization_id', 'name', 'type', 'url', 'host', 'port', 'method', 'keyword', 'keyword_mode',
        'expected_status_min', 'expected_status_max', 'interval_seconds', 'timeout_seconds',
        'failure_threshold', 'recovery_threshold', 'is_paused', 'is_public',
    ];

    protected function casts(): array
    {
        return [
            'is_paused' => 'boolean',
            'is_public' => 'boolean',
            'is_flapping' => 'boolean',
            'next_check_at' => 'immutable_datetime',
            'claimed_until' => 'immutable_datetime',
            'last_checked_at' => 'immutable_datetime',
        ];
    }

    protected static function booted(): void
    {
        static::created(function (Monitor $monitor) {
            // Stable per-monitor offset so monitors spread across their interval (ADR 0004).
            $monitor->forceFill(['jitter_offset_ms' => self::jitterFor($monitor->id, (int) ($monitor->interval_seconds ?? 60))])->saveQuietly();
        });
    }

    public static function jitterFor(int $id, int $intervalSeconds): int
    {
        return (int) (hexdec(substr(hash('sha256', 'monitor:'.$id), 0, 8)) % ($intervalSeconds * 1000));
    }

    /**
     * @return HasMany<CheckResult, $this>
     */
    public function results(): HasMany
    {
        return $this->hasMany(CheckResult::class);
    }

    /**
     * @return HasMany<Incident, $this>
     */
    public function incidents(): HasMany
    {
        return $this->hasMany(Incident::class);
    }

    /**
     * @return BelongsToMany<MaintenanceWindow, $this>
     */
    public function maintenanceWindows(): BelongsToMany
    {
        return $this->belongsToMany(MaintenanceWindow::class);
    }

    public function displayTarget(): string
    {
        return $this->type === 'tcp' ? "{$this->host}:{$this->port}" : (string) $this->url;
    }
}
