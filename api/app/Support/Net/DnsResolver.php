<?php

namespace App\Support\Net;

final class DnsResolver implements Resolver
{
    public function resolve(string $host): array
    {
        $addresses = [];

        $records = @dns_get_record($host, DNS_A | DNS_AAAA);
        if (is_array($records)) {
            foreach ($records as $record) {
                $ip = $record['ip'] ?? $record['ipv6'] ?? null;
                if (is_string($ip)) {
                    $addresses[] = $ip;
                }
            }
        }

        if ($addresses === []) {
            $fallback = @gethostbynamel($host);
            if (is_array($fallback)) {
                $addresses = $fallback;
            }
        }

        return array_values(array_unique($addresses));
    }
}
