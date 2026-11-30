#!/bin/sh
# Entrypoint for the Render image. Prepares the app, then hands over to supervisord.
# It only creates (schema, tables, demo rows when missing); it never drops anything.
set -eu
cd /app

# Render's generateValue gives a bare base64 256-bit key; Laravel expects a "base64:" prefix.
case "${APP_KEY:-}" in
  "") echo "APP_KEY is not set" >&2; exit 1 ;;
  base64:*) ;;
  *) APP_KEY="base64:${APP_KEY}"; export APP_KEY ;;
esac

export PORT="${PORT:-10000}"

php artisan config:cache
php artisan route:cache
php artisan statuswatch:prepare-schema
php artisan migrate --force

# Creates the demo organisation only if it does not exist yet. The owner password
# comes from DEMO_OWNER_PASSWORD and is never printed.
if [ "${DEMO_SEED:-true}" = "true" ]; then
  php artisan db:seed --class='Database\Seeders\DemoSeeder' --force
fi

exec supervisord -c /etc/supervisor/statuswatch.conf
