<?php

namespace Database\Seeders;

use Illuminate\Database\Seeder;

class DatabaseSeeder extends Seeder
{
    /**
     * Seed a demo organisation (refused in production).
     */
    public function run(): void
    {
        $this->call(DemoSeeder::class);
    }
}
