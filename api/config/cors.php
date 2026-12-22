<?php

/*
 * Browsers never call the API directly: the Next.js server does, server-side.
 * CORS is still locked to the web app's origin(s) so a stray browser call from
 * another site is refused. Set CORS_ALLOWED_ORIGINS (comma-separated) to
 * override; when unset or empty it falls back to WEB_URL.
 */

$origins = array_values(array_filter(array_map(
    fn (string $o) => rtrim(trim($o), '/'),
    explode(',', (string) env('CORS_ALLOWED_ORIGINS') ?: env('WEB_URL', 'http://localhost:3000')),
), fn (string $o) => $o !== '' && $o !== '*'));

return [

    'paths' => ['api/*'],

    'allowed_methods' => ['GET', 'POST', 'PATCH', 'DELETE'],

    'allowed_origins' => $origins,

    'allowed_origins_patterns' => [],

    'allowed_headers' => ['Accept', 'Authorization', 'Content-Type'],

    'exposed_headers' => [],

    'max_age' => 600,

    'supports_credentials' => false,

];
