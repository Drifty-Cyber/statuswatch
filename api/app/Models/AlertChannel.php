<?php

namespace App\Models;

use App\Support\Tenancy\BelongsToOrganization;
use Illuminate\Database\Eloquent\Model;

class AlertChannel extends Model
{
    use BelongsToOrganization;

    public const TYPES = ['email', 'slack'];

    protected $fillable = ['organization_id', 'type', 'name', 'config', 'enabled'];

    protected $hidden = ['config'];

    protected function casts(): array
    {
        return [
            // Webhook URLs are secrets: encrypted at rest (ADR 0008).
            'config' => 'encrypted:array',
            'enabled' => 'boolean',
        ];
    }

    /**
     * A display-safe target: the email address, or the Slack webhook with its secret path masked.
     */
    public function maskedTarget(): string
    {
        if ($this->type === 'email') {
            return (string) ($this->config['email'] ?? '');
        }

        return 'https://hooks.slack.com/services/****';
    }
}
