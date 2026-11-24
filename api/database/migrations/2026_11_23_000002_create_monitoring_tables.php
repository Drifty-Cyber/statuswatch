<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('monitors', function (Blueprint $table) {
            $table->id();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('name', 120);
            $table->string('type', 16);
            $table->string('url', 2048)->nullable();
            $table->string('host', 253)->nullable();
            $table->unsignedInteger('port')->nullable();
            $table->string('method', 8)->default('GET');
            $table->string('keyword', 200)->nullable();
            $table->string('keyword_mode', 8)->nullable();
            $table->unsignedSmallInteger('expected_status_min')->default(200);
            $table->unsignedSmallInteger('expected_status_max')->default(299);
            $table->unsignedSmallInteger('interval_seconds')->default(60);
            $table->unsignedSmallInteger('timeout_seconds')->default(10);
            $table->unsignedSmallInteger('failure_threshold')->default(2);
            $table->unsignedSmallInteger('recovery_threshold')->default(2);
            $table->string('status', 16)->default('pending');
            $table->boolean('is_paused')->default(false);
            $table->boolean('is_public')->default(true);
            $table->boolean('is_flapping')->default(false);
            $table->unsignedInteger('consecutive_failures')->default(0);
            $table->unsignedInteger('consecutive_successes')->default(0);
            $table->unsignedInteger('jitter_offset_ms')->default(0);
            $table->timestampTz('next_check_at', 3)->nullable();
            $table->timestampTz('claimed_until', 3)->nullable();
            $table->timestampTz('last_checked_at')->nullable();
            $table->unsignedInteger('last_response_ms')->nullable();
            $table->string('last_error', 255)->nullable();
            $table->timestamps();
            $table->index(['organization_id', 'name']);
        });

        // The dispatcher's hot path: only active monitors, ordered by due time.
        DB::statement('CREATE INDEX monitors_due_idx ON monitors (next_check_at) WHERE is_paused = false');

        Schema::create('check_results', function (Blueprint $table) {
            $table->id();
            $table->foreignId('monitor_id')->constrained()->cascadeOnDelete();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->timestampTz('checked_at');
            $table->timestampTz('scheduled_for', 3)->nullable();
            $table->boolean('ok');
            $table->unsignedSmallInteger('status_code')->nullable();
            $table->unsignedInteger('response_time_ms')->nullable();
            $table->string('error', 255)->nullable();
            $table->boolean('is_confirmation')->default(false);
            $table->index(['monitor_id', 'checked_at']);
            $table->index('checked_at');
        });

        Schema::create('check_rollups', function (Blueprint $table) {
            $table->id();
            $table->foreignId('monitor_id')->constrained()->cascadeOnDelete();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('period', 4);
            $table->timestampTz('bucket_start');
            $table->unsignedInteger('checks');
            $table->unsignedInteger('failures');
            $table->unsignedBigInteger('total_ms');
            $table->unsignedInteger('avg_ms');
            $table->unsignedInteger('max_ms');
            $table->unique(['monitor_id', 'period', 'bucket_start']);
            $table->index(['period', 'bucket_start']);
        });

        Schema::create('state_changes', function (Blueprint $table) {
            $table->id();
            $table->foreignId('monitor_id')->constrained()->cascadeOnDelete();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('from_status', 16);
            $table->string('to_status', 16);
            $table->timestampTz('changed_at');
            $table->index(['monitor_id', 'changed_at']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('state_changes');
        Schema::dropIfExists('check_rollups');
        Schema::dropIfExists('check_results');
        Schema::dropIfExists('monitors');
    }
};
