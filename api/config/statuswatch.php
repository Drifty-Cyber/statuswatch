<?php

return [
    'web_url' => env('WEB_URL', 'http://localhost:3000'),

    // ADR 0005. Only for self-hosters monitoring their own intranet.
    'allow_private_networks' => (bool) env('MONITOR_ALLOW_PRIVATE_NETWORKS', false),

    // Deploy-time caps (keep both small on free hosting).
    'max_monitors_per_org' => (int) env('MAX_MONITORS_PER_ORG', 500),
    'min_interval_seconds' => (int) env('MONITOR_MIN_INTERVAL_SECONDS', 30),

    // Optional shared secret proving a request came from our web server; only then is its client-IP header trusted.
    'web_proxy_secret' => env('WEB_PROXY_SECRET'),

    'checks' => [
        'queue' => env('CHECKS_QUEUE', 'checks'),
        'max_backlog' => (int) env('CHECKS_MAX_BACKLOG', 5000),
        'batch_size' => (int) env('CHECKS_BATCH_SIZE', 500),
        'tick_seconds' => (int) env('CHECKS_TICK_SECONDS', 5),
        'claim_grace_seconds' => 15,
        'max_body_bytes' => 1024 * 1024,
        'max_redirects' => 5,
        'user_agent' => 'Statuswatch/1.0 (+uptime monitor)',
    ],

    'flapping' => [
        'threshold' => (int) env('FLAP_THRESHOLD', 4),
        'window_minutes' => (int) env('FLAP_WINDOW_MINUTES', 30),
    ],

    'retention' => [
        'raw_days' => (int) env('RETENTION_RAW_DAYS', 7),
        'hourly_days' => (int) env('RETENTION_HOURLY_DAYS', 90),
        'daily_days' => (int) env('RETENTION_DAILY_DAYS', 400),
        'state_change_days' => 30,
        'batch_size' => 5000,
    ],

    'alerts' => [
        'queue' => 'alerts',
        'slack_driver' => env('SLACK_DRIVER', 'log'),
    ],

    'invitation_days' => 7,

    'demo' => [
        'allow_in_production' => (bool) env('DEMO_SEED_IN_PRODUCTION', false),
        'owner_password' => env('DEMO_OWNER_PASSWORD'),
    ],
];
