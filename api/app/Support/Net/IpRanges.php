<?php

namespace App\Support\Net;

/**
 * Classifies IP addresses for the SSRF guard (ADR 0005).
 *
 * The lists are explicit rather than relying only on FILTER_FLAG_NO_PRIV_RANGE,
 * because PHP's built-in ranges miss CGNAT, benchmarking, NAT64, 6to4 and others.
 */
final class IpRanges
{
    /** @var list<string> */
    private const BLOCKED_V4 = [
        '0.0.0.0/8',          // "this network", 0.0.0.0 reaches localhost on Linux
        '10.0.0.0/8',         // private
        '100.64.0.0/10',      // carrier-grade NAT
        '127.0.0.0/8',        // loopback
        '169.254.0.0/16',     // link-local, includes 169.254.169.254 cloud metadata
        '172.16.0.0/12',      // private
        '192.0.0.0/24',       // IETF protocol assignments
        '192.0.2.0/24',       // documentation
        '192.88.99.0/24',     // 6to4 relay anycast
        '192.168.0.0/16',     // private
        '198.18.0.0/15',      // benchmarking
        '198.51.100.0/24',    // documentation
        '203.0.113.0/24',     // documentation
        '224.0.0.0/4',        // multicast
        '240.0.0.0/4',        // reserved, includes 255.255.255.255 broadcast
    ];

    /** @var list<string> */
    private const BLOCKED_V6 = [
        '::/96',              // unspecified, loopback and deprecated IPv4-compatible
        '::ffff:0:0/96',      // IPv4-mapped: would bypass the IPv4 list
        '64:ff9b::/96',       // NAT64 well-known prefix
        '64:ff9b:1::/48',     // local-use NAT64
        '100::/64',           // discard
        '2001::/23',          // IETF protocol assignments, includes Teredo
        '2001:db8::/32',      // documentation
        '2002::/16',          // 6to4: embeds an IPv4 address
        'fc00::/7',           // unique local, includes fd00:ec2::254 (AWS metadata)
        'fe80::/10',          // link-local
        'fec0::/10',          // deprecated site-local
        'ff00::/8',           // multicast
    ];

    public static function isIp(string $value): bool
    {
        return filter_var($value, FILTER_VALIDATE_IP) !== false;
    }

    /**
     * True only for a syntactically valid, globally routable unicast address.
     */
    public static function isPublic(string $ip): bool
    {
        if (! self::isIp($ip)) {
            return false;
        }

        $packed = inet_pton($ip);
        if ($packed === false) {
            return false;
        }

        $ranges = strlen($packed) === 4 ? self::BLOCKED_V4 : self::BLOCKED_V6;

        foreach ($ranges as $cidr) {
            if (self::inCidr($packed, $cidr)) {
                return false;
            }
        }

        // Belt and braces: PHP's own lists must agree too.
        return filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false;
    }

    private static function inCidr(string $packed, string $cidr): bool
    {
        [$network, $bits] = explode('/', $cidr);
        $net = inet_pton($network);

        if ($net === false || strlen($net) !== strlen($packed)) {
            return false;
        }

        $bits = (int) $bits;
        $fullBytes = intdiv($bits, 8);

        if (substr($packed, 0, $fullBytes) !== substr($net, 0, $fullBytes)) {
            return false;
        }

        $remaining = $bits % 8;
        if ($remaining === 0) {
            return true;
        }

        $mask = (0xFF << (8 - $remaining)) & 0xFF;

        return (ord($packed[$fullBytes]) & $mask) === (ord($net[$fullBytes]) & $mask);
    }
}
