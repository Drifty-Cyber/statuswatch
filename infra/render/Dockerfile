# Single-container backend for Render's free tier: HTTP API, one queue worker
# for every queue, and the scheduler, run by supervisord on Render's $PORT.
# Build context is the repository root:
#   docker build -f infra/render/Dockerfile -t statuswatch-render .
# The multi-container setup for self-hosting stays in infra/docker-compose.yml.

FROM php:8.4-cli-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq-dev libzip-dev unzip git supervisor \
    && docker-php-ext-install pdo_pgsql pcntl zip opcache \
    && pecl install redis && docker-php-ext-enable redis \
    && rm -rf /var/lib/apt/lists/*

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
COPY infra/render/php.ini /usr/local/etc/php/conf.d/zz-statuswatch.ini

WORKDIR /app
COPY api/composer.json api/composer.lock ./
RUN composer install --no-dev --no-scripts --no-autoloader --prefer-dist --no-interaction

COPY api/ ./
RUN composer dump-autoload --optimize --no-dev \
    && rm -f .env \
    && chown -R www-data:www-data storage bootstrap/cache

COPY infra/render/supervisord.conf /etc/supervisor/statuswatch.conf
COPY --chmod=755 infra/render/start.sh /usr/local/bin/statuswatch-start

ENV APP_ENV=production \
    APP_DEBUG=false \
    LOG_CHANNEL=stderr \
    PORT=10000 \
    PHP_CLI_SERVER_WORKERS=2

USER www-data
EXPOSE 10000
CMD ["statuswatch-start"]
