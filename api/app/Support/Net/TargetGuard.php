<?php

namespace App\Support\Net;

/**
 * SSRF guard for anything a tenant can make the server connect to (ADR 0005).
 *
 * Runs when a monitor is saved and again right before every check, because DNS
 * answers can change between the two (rebinding). The caller must connect to
 * the returned VettedTarget's IP, not re-resolve the host.
 */
final class TargetGuard
{
    /** Ports of internal services that a TCP monitor may not probe. */
    public const BLOCKED_TCP_PORTS = [
        0, 19, 22, 23, 25, 111, 135, 137, 138, 139, 445, 465, 587,
        2049, 2375, 2376, 2379, 2380, 3306, 4369, 5432, 5672, 5984,
        6379, 6443, 9000, 9042, 9200, 9300, 10250, 10255, 11211,
        15672, 25672, 27017, 27018, 50070,
    ];

    private const BLOCKED_HOSTNAMES = ['localhost', 'metadata', 'instance-data', 'metadata.google.internal'];

    private const BLOCKED_SUFFIXES = ['.localhost', '.internal', '.local', '.localdomain', '.home.arpa'];

    public function __construct(
        private readonly Resolver $resolver,
        private readonly bool $allowPrivateNetworks = false,
    ) {}

    public function vetUrl(string $url): VettedTarget
    {
        if (strlen($url) > 2048 || preg_match('/[\x00-\x20\x7f\\\\]/', $url)) {
            throw new BlockedTarget('The URL contains characters that are not allowed.');
        }

        $parts = parse_url($url);
        if ($parts === false || ! isset($parts['scheme'], $parts['host'])) {
            throw new BlockedTarget('The URL is not valid.');
        }

        $scheme = strtolower($parts['scheme']);
        if (! in_array($scheme, ['http', 'https'], true)) {
            throw new BlockedTarget('Only http and https URLs can be monitored.');
        }

        if (isset($parts['user']) || isset($parts['pass'])) {
            throw new BlockedTarget('URLs with embedded credentials are not allowed.');
        }

        $port = $parts['port'] ?? ($scheme === 'https' ? 443 : 80);

        $target = $this->vet($parts['host'], (int) $port);

        return new VettedTarget($scheme, $target->host, $target->port, $target->ip, $url);
    }

    public function vetHostPort(string $host, int $port): VettedTarget
    {
        if (in_array($port, self::BLOCKED_TCP_PORTS, true) && ! $this->allowPrivateNetworks) {
            throw new BlockedTarget("Port {$port} is reserved for internal services and cannot be monitored.");
        }

        return $this->vet($host, $port);
    }

    private function vet(string $rawHost, int $port): VettedTarget
    {
        if ($port < 1 || $port > 65535) {
            throw new BlockedTarget('The port must be between 1 and 65535.');
        }

        $host = $this->normaliseHost($rawHost);

        if (IpRanges::isIp($host)) {
            $this->assertAllowed($host);

            return new VettedTarget('tcp', $host, $port, $host);
        }

        if (! $this->allowPrivateNetworks) {
            if (in_array($host, self::BLOCKED_HOSTNAMES, true)) {
                throw new BlockedTarget('This host is not allowed.');
            }
            foreach (self::BLOCKED_SUFFIXES as $suffix) {
                if (str_ends_with($host, $suffix)) {
                    throw new BlockedTarget('This host is not allowed.');
                }
            }
        }

        $addresses = $this->resolver->resolve($host);
        if ($addresses === []) {
            throw new BlockedTarget('The host name does not resolve.');
        }

        // Every answer must be safe: the attacker decides which one a client would pick.
        foreach ($addresses as $ip) {
            $this->assertAllowed($ip);
        }

        return new VettedTarget('tcp', $host, $port, $addresses[0]);
    }

    private function assertAllowed(string $ip): void
    {
        if (! IpRanges::isIp($ip)) {
            throw new BlockedTarget('The host resolved to an invalid address.');
        }

        if (! $this->allowPrivateNetworks && ! IpRanges::isPublic($ip)) {
            throw new BlockedTarget('The target resolves to a blocked address (private, loopback, link-local or reserved).');
        }
    }

    private function normaliseHost(string $host): string
    {
        $host = strtolower(trim($host));

        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            $host = substr($host, 1, -1);
        }

        $host = rtrim($host, '.');

        if ($host === '' || strlen($host) > 253) {
            throw new BlockedTarget('The host name is not valid.');
        }

        if (IpRanges::isIp($host)) {
            return $host;
        }

        // Shorthand or encoded IPv4 forms (2130706433, 0x7f.1, 127.1, 0177.0.0.1) are parsed
        // by some clients as loopback. Only canonical dotted quads are accepted as literals.
        if (preg_match('/^[0-9a-fx.]+$/', $host) && preg_match('/^[0-9x.]+$/', $host)) {
            throw new BlockedTarget('Numeric host names must be written as a standard IP address.');
        }

        if (! preg_match('/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/', $host)) {
            throw new BlockedTarget('The host name is not valid.');
        }

        return $host;
    }
}
