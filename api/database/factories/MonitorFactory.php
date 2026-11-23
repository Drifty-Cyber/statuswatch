<?php

namespace Database\Factories;

use App\Models\Monitor;
use Illuminate\Database\Eloquent\Factories\Factory;

/**
 * @extends Factory<Monitor>
 */
class MonitorFactory extends Factory
{
    protected $model = Monitor::class;

    public function definition(): array
    {
        return [
            'name' => fake()->words(2, true),
            'type' => 'http',
            'url' => 'https://example.com/health',
            'method' => 'GET',
            'interval_seconds' => 60,
            'timeout_seconds' => 10,
            'failure_threshold' => 2,
            'recovery_threshold' => 2,
            'is_public' => true,
        ];
    }

    public function tcp(): static
    {
        return $this->state(['type' => 'tcp', 'url' => null, 'host' => 'example.com', 'port' => 443]);
    }

    public function keyword(string $keyword = 'OK', string $mode = 'present'): static
    {
        return $this->state(['type' => 'keyword', 'keyword' => $keyword, 'keyword_mode' => $mode]);
    }
}
