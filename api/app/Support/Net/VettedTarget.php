<?php

namespace App\Support\Net;

/**
 * A target that passed the guard, with the exact address the connection must use.
 */
final readonly class VettedTarget
{
    public function __construct(
        public string $scheme,
        public string $host,
        public int $port,
        public string $ip,
        public ?string $url = null,
    ) {}

    /**
     * The value for CURLOPT_RESOLVE that pins the host to the vetted address.
     */
    public function curlResolve(): string
    {
        $ip = str_contains($this->ip, ':') ? "[{$this->ip}]" : $this->ip;

        return "{$this->host}:{$this->port}:{$ip}";
    }

    public function socketAddress(): string
    {
        $ip = str_contains($this->ip, ':') ? "[{$this->ip}]" : $this->ip;

        return "tcp://{$ip}:{$this->port}";
    }
}
