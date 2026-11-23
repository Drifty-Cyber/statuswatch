<?php

use App\Support\Net\BlockedTarget;
use App\Support\Net\IpRanges;
use App\Support\Net\TargetGuard;

function guard(array $dns = [], bool $allowPrivate = false): TargetGuard
{
    return new TargetGuard(new FakeResolver($dns), $allowPrivate);
}

it('blocks non-public addresses', function (string $ip) {
    expect(IpRanges::isPublic($ip))->toBeFalse();
})->with([
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '169.254.170.2', '100.64.0.1', '0.0.0.0', '0.1.2.3', '224.0.0.1',
    '255.255.255.255', '240.0.0.1', '198.18.0.1', '192.0.2.1', '203.0.113.9',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    '::ffff:169.254.169.254', '64:ff9b::7f00:1', '2002:7f00:1::', 'ff02::1', '2001:db8::1', '::127.0.0.1',
]);

it('allows public addresses', function (string $ip) {
    expect(IpRanges::isPublic($ip))->toBeTrue();
})->with(['93.184.215.14', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2a00:1450:4009:820::200e']);

it('rejects URLs that point at internal targets', function (string $url, array $dns = []) {
    guard($dns)->vetUrl($url);
})->throws(BlockedTarget::class)->with([
    'loopback literal' => ['http://127.0.0.1/'],
    'metadata literal' => ['http://169.254.169.254/latest/meta-data/'],
    'ipv6 loopback' => ['http://[::1]:8080/'],
    'ipv4-mapped ipv6' => ['http://[::ffff:127.0.0.1]/'],
    'decimal ip' => ['http://2130706433/'],
    'hex ip' => ['http://0x7f000001/'],
    'short ip' => ['http://127.1/'],
    'octal ip' => ['http://0177.0.0.1/'],
    'localhost' => ['http://localhost:3000/'],
    'sub.localhost' => ['http://api.localhost/'],
    'gcp metadata' => ['http://metadata.google.internal/computeMetadata/v1/'],
    'internal suffix' => ['https://db.internal/'],
    'dns to private' => ['https://intranet.example.com/', ['intranet.example.com' => ['10.1.2.3']]],
    'dns to metadata' => ['https://rebind.example.com/', ['rebind.example.com' => ['169.254.169.254']]],
    'mixed answers' => ['https://mixed.example.com/', ['mixed.example.com' => ['93.184.215.14', '127.0.0.1']]],
    'unresolvable' => ['https://nope.example.com/', ['nope.example.com' => []]],
    'ftp scheme' => ['ftp://example.com/file'],
    'file scheme' => ['file:///etc/passwd'],
    'gopher scheme' => ['gopher://example.com/'],
    'credentials' => ['https://user:pass@example.com/'],
    'backslash trick' => ['https://example.com\\@127.0.0.1/'],
    'whitespace' => ['https://exa mple.com/'],
    'no host' => ['https:///path'],
]);

it('accepts a normal public URL and pins the vetted address', function () {
    $target = guard(['status.example.com' => ['93.184.215.14']])->vetUrl('https://status.example.com/health');

    expect($target->ip)->toBe('93.184.215.14')
        ->and($target->port)->toBe(443)
        ->and($target->curlResolve())->toBe('status.example.com:443:93.184.215.14');
});

it('blocks TCP ports of internal services', function (int $port) {
    guard()->vetHostPort('example.com', $port);
})->throws(BlockedTarget::class)->with([22, 25, 3306, 5432, 6379, 11211, 9200, 27017, 2375, 10250]);

it('blocks TCP targets on private hosts', function () {
    guard(['db.example.com' => ['192.168.0.10']])->vetHostPort('db.example.com', 8443);
})->throws(BlockedTarget::class);

it('allows a public TCP target', function () {
    expect(guard()->vetHostPort('example.com', 443)->socketAddress())->toBe('tcp://93.184.215.14:443');
});

it('lets self-hosters opt in to private networks', function () {
    $target = guard(['nas.lan.example' => ['192.168.1.20']], allowPrivate: true)->vetUrl('http://nas.lan.example/');

    expect($target->ip)->toBe('192.168.1.20');
});
