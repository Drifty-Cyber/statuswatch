<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/**
 * Creates the PostgreSQL schema named first in DB_SEARCH_PATH if it is missing,
 * so Statuswatch can live in its own schema on a shared database. It only ever
 * creates; it never drops or alters anything.
 */
class PrepareSchema extends Command
{
    protected $signature = 'statuswatch:prepare-schema';

    protected $description = 'Create the configured PostgreSQL schema if it does not exist';

    public function handle(): int
    {
        $connection = DB::connection();
        if ($connection->getDriverName() !== 'pgsql') {
            $this->info('Not PostgreSQL; nothing to do.');

            return self::SUCCESS;
        }

        $searchPath = config('database.connections.'.$connection->getName().'.search_path');
        $schema = trim((string) (is_array($searchPath) ? ($searchPath[0] ?? '') : explode(',', (string) $searchPath)[0]), " \"'");

        // The name is interpolated into DDL, so only plain identifiers are accepted.
        if (preg_match('/^[a-z_][a-z0-9_]{0,62}$/', $schema) !== 1) {
            $this->error('DB_SEARCH_PATH must start with a plain lowercase schema name.');

            return self::FAILURE;
        }

        if ($schema === 'public') {
            $this->info('Using the public schema.');

            return self::SUCCESS;
        }

        $connection->statement(sprintf('CREATE SCHEMA IF NOT EXISTS "%s"', $schema));
        $this->info("Schema {$schema} is ready.");

        return self::SUCCESS;
    }
}
