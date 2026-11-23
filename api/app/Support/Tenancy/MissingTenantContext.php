<?php

namespace App\Support\Tenancy;

use LogicException;

/**
 * Thrown when organisation-owned data is touched without a tenant context.
 * A programming error: fail loudly rather than return another tenant's rows.
 */
class MissingTenantContext extends LogicException
{
    public function __construct(string $message = 'No organisation context is set for this operation.')
    {
        parent::__construct($message);
    }
}
