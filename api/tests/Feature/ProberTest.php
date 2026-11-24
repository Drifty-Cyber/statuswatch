<?php

use App\Monitoring\NetworkProber;
use App\Support\Net\TargetGuard;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;

/*
 * Real NetworkProber against Http::fake and a fake resolver: no traffic leaves the machine.
 */
beforeEach(function () {
    Http::preventStrayRequests();
    $this->resolver = fakeResolver([
        'app.example.com' => ['93.184.215.14'],
        'other.example.com' => ['93.184.215.15'],
    ]);
    ['org' => $this->org] = orgWithMember();
});

function probe(array $attrs)
{
    return app(NetworkProber::class)->probe(monitorFor(test()->org, $attrs));
}

it('reports up with status and response time', function () {
    Http::fake(['https://app.example.com/health' => Http::response('ok', 200)]);

    $result = probe(['url' => 'https://app.example.com/health']);

    expect($result->ok)->toBeTrue()->and($result->statusCode)->toBe(200)->and($result->responseTimeMs)->toBeInt();
});

it('reports down on an unexpected status', function () {
    Http::fake(['*' => Http::response('boom', 503)]);

    $result = probe(['url' => 'https://app.example.com/']);

    expect($result->ok)->toBeFalse()->and($result->error)->toBe('Unexpected status 503');
});

it('honours a custom expected status range', function () {
    Http::fake(['*' => Http::response('', 401)]);

    expect(probe(['url' => 'https://app.example.com/', 'expected_status_min' => 401, 'expected_status_max' => 401])->ok)->toBeTrue();
});

it('checks keywords that must be present or absent', function () {
    Http::fake(['https://app.example.com/' => Http::response('<h1>All systems operational</h1>')]);

    expect(probe(['type' => 'keyword', 'url' => 'https://app.example.com/', 'keyword' => 'operational', 'keyword_mode' => 'present'])->ok)->toBeTrue()
        ->and(probe(['type' => 'keyword', 'url' => 'https://app.example.com/', 'keyword' => 'Maintenance', 'keyword_mode' => 'present'])->error)->toBe('Keyword not found')
        ->and(probe(['type' => 'keyword', 'url' => 'https://app.example.com/', 'keyword' => 'error', 'keyword_mode' => 'absent'])->ok)->toBeTrue();
});

it('follows redirects to public hosts', function () {
    Http::fake([
        'https://app.example.com/old' => Http::response('', 301, ['Location' => 'https://other.example.com/new']),
        'https://other.example.com/new' => Http::response('fine', 200),
    ]);

    expect(probe(['url' => 'https://app.example.com/old'])->ok)->toBeTrue();
});

it('re-checks every redirect hop and refuses internal targets (SSRF via redirect)', function () {
    Http::fake([
        'https://app.example.com/go' => Http::response('', 302, ['Location' => 'http://169.254.169.254/latest/meta-data/iam']),
    ]);

    $result = probe(['url' => 'https://app.example.com/go']);

    expect($result->ok)->toBeFalse()->and($result->error)->toStartWith('Blocked:');
    Http::assertSentCount(1);
    Http::assertNotSent(fn (Request $r) => str_contains($r->url(), '169.254'));
});

it('stops after too many redirects', function () {
    Http::fake(['*' => Http::response('', 302, ['Location' => 'https://app.example.com/loop'])]);

    expect(probe(['url' => 'https://app.example.com/loop'])->error)->toBe('Too many redirects');
});

it('re-resolves at check time and blocks a host that now points inside (DNS rebinding)', function () {
    Http::fake(['*' => Http::response('secret', 200)]);
    $monitor = monitorFor($this->org, ['url' => 'https://app.example.com/']);

    // Saved while public; the attacker then flips DNS to the metadata address.
    $this->resolver->map['app.example.com'] = ['169.254.169.254'];
    $result = app(NetworkProber::class)->probe($monitor);

    expect($result->ok)->toBeFalse()->and($result->error)->toContain('blocked address');
    Http::assertNothingSent();
});

it('pins the connection to the vetted IP and never lets curl follow redirects', function () {
    $target = app(TargetGuard::class)->vetUrl('https://app.example.com/');
    $options = NetworkProber::requestOptions($target, false);

    expect($options['curl'][CURLOPT_RESOLVE])->toBe(['app.example.com:443:93.184.215.14'])
        ->and($options['curl'][CURLOPT_PROTOCOLS])->toBe(CURLPROTO_HTTP | CURLPROTO_HTTPS)
        ->and($options['allow_redirects'])->toBeFalse();
});

it('connects to a TCP port', function () {
    config(['statuswatch.allow_private_networks' => true]);
    $server = stream_socket_server('tcp://127.0.0.1:0', $errno, $errstr);
    $port = (int) substr(strrchr(stream_socket_get_name($server, false), ':'), 1);

    $up = probe(['type' => 'tcp', 'url' => null, 'host' => '127.0.0.1', 'port' => $port, 'timeout_seconds' => 2]);
    fclose($server);
    $down = probe(['type' => 'tcp', 'url' => null, 'host' => '127.0.0.1', 'port' => $port, 'timeout_seconds' => 2]);

    expect($up->ok)->toBeTrue()->and($down->ok)->toBeFalse()->and($down->error)->toStartWith('TCP connect failed');
});

it('blocks TCP checks to loopback by default', function () {
    $result = probe(['type' => 'tcp', 'url' => null, 'host' => '127.0.0.1', 'port' => 8443]);

    expect($result->ok)->toBeFalse()->and($result->error)->toStartWith('Blocked:');
});
