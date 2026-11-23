<?php

namespace App\Support\Tenancy;

use App\Models\Organization;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use LogicException;

/**
 * For every organisation-owned model (ADR 0003):
 *  - queries are limited to the current organisation;
 *  - new rows are stamped with it;
 *  - writing a row for another organisation, moving a row, or querying with
 *    no organisation context at all, throws.
 *
 * Cross-tenant code (dispatcher, rollups, retention) opts out with withoutTenancy().
 *
 * @mixin Model
 */
trait BelongsToOrganization
{
    public const TENANT_SCOPE = 'organization';

    public static function bootBelongsToOrganization(): void
    {
        static::addGlobalScope(self::TENANT_SCOPE, function (Builder $query) {
            $query->where($query->qualifyColumn('organization_id'), app(TenantContext::class)->id());
        });

        static::creating(function (Model $model) {
            $context = app(TenantContext::class);
            $current = $model->getAttribute('organization_id');

            if (! $context->has()) {
                // Background code may create rows without a context, but only with an explicit owner.
                if ($current === null) {
                    throw new MissingTenantContext;
                }

                return;
            }

            if ($current === null) {
                $model->setAttribute('organization_id', $context->id());
            } elseif ((int) $current !== $context->id()) {
                throw new LogicException('Refusing to create a record for a different organisation.');
            }
        });

        static::updating(function (Model $model) {
            if ($model->isDirty('organization_id')) {
                throw new LogicException('A record cannot be moved to another organisation.');
            }
        });
    }

    /**
     * @return BelongsTo<Organization, $this>
     */
    public function organization(): BelongsTo
    {
        return $this->belongsTo(Organization::class);
    }

    /**
     * Query across all organisations. System-level code only.
     *
     * @return Builder<static>
     */
    public static function withoutTenancy(): Builder
    {
        return static::query()->withoutGlobalScope(self::TENANT_SCOPE);
    }
}
