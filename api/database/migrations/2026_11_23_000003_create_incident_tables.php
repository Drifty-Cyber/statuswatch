<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('incidents', function (Blueprint $table) {
            $table->id();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->foreignId('monitor_id')->nullable()->constrained()->nullOnDelete();
            $table->string('title', 160);
            $table->string('status', 16);
            $table->string('impact', 16);
            $table->string('source', 8);
            $table->boolean('is_public')->default(true);
            $table->timestampTz('started_at');
            $table->timestampTz('resolved_at')->nullable();
            $table->timestamps();
            $table->index(['organization_id', 'started_at']);
        });

        // At most one open automatic incident per monitor, even under concurrent check results.
        DB::statement("CREATE UNIQUE INDEX incidents_one_open_auto ON incidents (monitor_id) WHERE resolved_at IS NULL AND source = 'auto'");

        Schema::create('incident_updates', function (Blueprint $table) {
            $table->id();
            $table->foreignId('incident_id')->constrained()->cascadeOnDelete();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('status', 16);
            $table->string('kind', 16)->default('update');
            $table->text('message');
            $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
            $table->timestamps();
            $table->index(['incident_id', 'created_at']);
        });

        Schema::create('maintenance_windows', function (Blueprint $table) {
            $table->id();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('title', 160);
            $table->text('description')->nullable();
            $table->timestampTz('starts_at');
            $table->timestampTz('ends_at');
            $table->timestamps();
            $table->index(['organization_id', 'starts_at']);
        });

        Schema::create('maintenance_window_monitor', function (Blueprint $table) {
            $table->foreignId('maintenance_window_id')->constrained()->cascadeOnDelete();
            $table->foreignId('monitor_id')->constrained()->cascadeOnDelete();
            $table->primary(['maintenance_window_id', 'monitor_id']);
        });

        Schema::create('alert_channels', function (Blueprint $table) {
            $table->id();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->string('type', 16);
            $table->string('name', 120);
            $table->text('config');
            $table->boolean('enabled')->default(true);
            $table->timestamps();
        });

        Schema::create('alert_deliveries', function (Blueprint $table) {
            $table->id();
            $table->foreignId('organization_id')->constrained()->cascadeOnDelete();
            $table->foreignId('alert_channel_id')->constrained()->cascadeOnDelete();
            $table->foreignId('incident_id')->constrained()->cascadeOnDelete();
            $table->string('event', 16);
            $table->string('status', 16)->default('pending');
            $table->unsignedSmallInteger('attempts')->default(0);
            $table->string('last_error', 255)->nullable();
            $table->timestampTz('sent_at')->nullable();
            $table->timestamps();
            $table->unique(['alert_channel_id', 'incident_id', 'event']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('alert_deliveries');
        Schema::dropIfExists('alert_channels');
        Schema::dropIfExists('maintenance_window_monitor');
        Schema::dropIfExists('maintenance_windows');
        Schema::dropIfExists('incident_updates');
        Schema::dropIfExists('incidents');
    }
};
