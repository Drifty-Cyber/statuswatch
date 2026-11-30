<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * When the API is publicly reachable (for example on Render with the web app on
 * Vercel), forwarded-IP headers cannot be trusted by source address, because
 * the web server's egress IPs are shared and change. Instead the web server
 * proves itself with a shared secret (WEB_PROXY_SECRET), and only then is its
 * client-IP header used for per-IP rate limits. Without the secret, or with a
 * wrong one, the normal TRUSTED_PROXIES handling applies.
 */
class TrustWebProxy
{
    public const SECRET_HEADER = 'X-Statuswatch-Proxy-Secret';

    public const IP_HEADER = 'X-Statuswatch-Client-Ip';

    public function handle(Request $request, Closure $next): Response
    {
        $secret = (string) config('statuswatch.web_proxy_secret');
        $given = (string) $request->headers->get(self::SECRET_HEADER, '');
        $ip = (string) $request->headers->get(self::IP_HEADER, '');

        if (strlen($secret) >= 32 && $given !== '' && hash_equals($secret, $given) && filter_var($ip, FILTER_VALIDATE_IP) !== false) {
            $request->server->set('REMOTE_ADDR', $ip);
            // Drop the proxy chain so Request::ip() returns exactly the vouched-for address.
            foreach (['X-Forwarded-For', 'Forwarded', 'X-Real-Ip'] as $header) {
                $request->headers->remove($header);
            }
        }

        $request->headers->remove(self::SECRET_HEADER);
        $request->headers->remove(self::IP_HEADER);

        return $next($request);
    }
}
