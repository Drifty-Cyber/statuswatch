<?php

namespace App\Monitoring;

final readonly class ProbeResult
{
    public function __construct(
        public bool $ok,
        public ?int $responseTimeMs = null,
        public ?int $statusCode = null,
        public ?string $error = null,
    ) {}

    public static function up(int $ms, ?int $statusCode = null): self
    {
        return new self(true, $ms, $statusCode);
    }

    public static function down(string $error, ?int $ms = null, ?int $statusCode = null): self
    {
        return new self(false, $ms, $statusCode, mb_substr($error, 0, 255));
    }
}
