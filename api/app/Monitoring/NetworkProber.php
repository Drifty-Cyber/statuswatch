<?php

namespace App\Monitoring;

use App\Models\Monitor;
use App\Support\Net\BlockedTarget;
use App\Support\Net\TargetGuard;
use App\Support\Net\VettedTarget;
use GuzzleHttp\Psr7\UriResolver;
use GuzzleHttp\Psr7\Utils;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Throwable;

/**
 * Runs one real check. Every hop is vetted by the SSRF guard and the
 * connection is pinned to the vetted IP (ADR 0005).
 */
class NetworkProber implements Prober
{
    public function __construct(private readonly TargetGuard $guard) {}

    public function probe(Monitor $monitor): ProbeResult
    {
        try {
            return $monitor->type === 'tcp' ? $this->probeTcp($monitor) : $this->probeHttp($monitor);
        } catch (BlockedTarget $e) {
            return ProbeResult::down('Blocked: '.$e->getMessage());
        }
    }

    private function probeHttp(Monitor $monitor): ProbeResult
    {
        $started = hrtime(true);
        $url = (string) $monitor->url;
        $maxRedirects = (int) config('statuswatch.checks.max_redirects');

        for ($hop = 0; $hop <= $maxRedirects; $hop++) {
            $target = $this->guard->vetUrl($url);
            $remaining = max(1, $monitor->timeout_seconds - intdiv((int) ((hrtime(true) - $started) / 1e6), 1000));

            try {
                $response = $this->request($monitor, $target, $remaining);
            } catch (ConnectionException $e) {
                return ProbeResult::down($this->describeConnectionError($e), $this->elapsed($started));
            } catch (Throwable $e) {
                return ProbeResult::down('Request failed: '.class_basename($e), $this->elapsed($started));
            }

            $status = $response->status();
            $location = $response->header('Location');

            if ($status >= 300 && $status < 400 && $location !== '') {
                $url = (string) UriResolver::resolve(Utils::uriFor($url), Utils::uriFor($location));

                continue;
            }

            $ms = $this->elapsed($started);

            if ($status < $monitor->expected_status_min || $status > $monitor->expected_status_max) {
                return ProbeResult::down("Unexpected status {$status}", $ms, $status);
            }

            if ($monitor->type === 'keyword') {
                $found = str_contains($this->readBody($response), (string) $monitor->keyword);
                $wanted = $monitor->keyword_mode !== 'absent';

                if ($found !== $wanted) {
                    return ProbeResult::down($wanted ? 'Keyword not found' : 'Keyword found but should be absent', $ms, $status);
                }
            }

            return ProbeResult::up($ms, $status);
        }

        return ProbeResult::down('Too many redirects', $this->elapsed($started));
    }

    private function request(Monitor $monitor, VettedTarget $target, int $timeout): Response
    {
        $method = $monitor->type === 'keyword' ? 'GET' : strtoupper($monitor->method ?: 'GET');

        return Http::withOptions(self::requestOptions($target, $monitor->type === 'keyword'))
            ->withUserAgent((string) config('statuswatch.checks.user_agent'))
            ->connectTimeout(min(10, $timeout))
            ->timeout($timeout)
            ->send($method, (string) $target->url);
    }

    /**
     * @return array<string, mixed>
     */
    public static function requestOptions(VettedTarget $target, bool $stream): array
    {
        return [
            'allow_redirects' => false,
            'http_errors' => false,
            'stream' => $stream,
            'curl' => [
                // Pin the host to the address the guard approved: no second DNS lookup.
                CURLOPT_RESOLVE => [$target->curlResolve()],
                CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            ],
        ];
    }

    private function readBody(Response $response): string
    {
        $limit = (int) config('statuswatch.checks.max_body_bytes');
        $stream = $response->toPsrResponse()->getBody();
        $body = '';

        while (! $stream->eof() && strlen($body) < $limit) {
            $chunk = $stream->read(min(65536, $limit - strlen($body)));
            if ($chunk === '') {
                break;
            }
            $body .= $chunk;
        }

        return $body;
    }

    private function probeTcp(Monitor $monitor): ProbeResult
    {
        $target = $this->guard->vetHostPort((string) $monitor->host, (int) $monitor->port);
        $started = hrtime(true);

        $socket = @stream_socket_client($target->socketAddress(), $errno, $errstr, $monitor->timeout_seconds);
        $ms = $this->elapsed($started);

        if ($socket === false) {
            return ProbeResult::down('TCP connect failed: '.($errstr ?: "error {$errno}"), $ms);
        }

        fclose($socket);

        return ProbeResult::up($ms);
    }

    private function describeConnectionError(ConnectionException $e): string
    {
        $message = $e->getMessage();

        return match (true) {
            str_contains($message, 'timed out'), str_contains($message, 'Timeout') => 'Timed out',
            str_contains($message, 'SSL'), str_contains($message, 'certificate') => 'TLS error',
            str_contains($message, 'refused') => 'Connection refused',
            default => 'Connection failed',
        };
    }

    private function elapsed(int|float $started): int
    {
        return (int) round((hrtime(true) - $started) / 1e6);
    }
}
