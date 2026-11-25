<?php

use App\Http\Controllers\AlertChannelController;
use App\Http\Controllers\AuthController;
use App\Http\Controllers\DashboardController;
use App\Http\Controllers\IncidentController;
use App\Http\Controllers\MaintenanceController;
use App\Http\Controllers\MonitorController;
use App\Http\Controllers\OrganizationController;
use App\Http\Controllers\StatusPageController;
use App\Http\Controllers\TeamController;
use Illuminate\Support\Facades\Route;

Route::post('/auth/register', [AuthController::class, 'register'])->middleware('throttle:register');
Route::post('/auth/login', [AuthController::class, 'login'])->middleware('throttle:login');

Route::get('/status/{slug}', StatusPageController::class)->middleware('throttle:status-page');

Route::middleware('auth:sanctum')->group(function () {
    Route::post('/auth/logout', [AuthController::class, 'logout']);
    Route::get('/me', [AuthController::class, 'me']);
    Route::post('/invitations/accept', [AuthController::class, 'acceptInvitation'])->middleware('throttle:invitation-accept');

    // Every route below runs in one organisation's tenant context (ADR 0003).
    Route::prefix('/orgs/{organization}')->middleware('tenant')->group(function () {
        Route::get('/', [OrganizationController::class, 'show']);

        Route::get('/monitors', [MonitorController::class, 'index']);
        Route::get('/monitors/{monitor}', [MonitorController::class, 'show']);
        Route::get('/monitors/{monitor}/results', [MonitorController::class, 'results']);

        Route::get('/members', [TeamController::class, 'members']);

        Route::get('/dashboard', DashboardController::class);
        Route::get('/maintenance', [MaintenanceController::class, 'index']);

        Route::get('/incidents', [IncidentController::class, 'index']);
        Route::get('/incidents/{incident}', [IncidentController::class, 'show']);

        Route::get('/alert-channels', [AlertChannelController::class, 'index']);
        Route::post('/alert-channels/{channel}/test', [AlertChannelController::class, 'test'])->middleware(['role:admin', 'throttle:alert-test']);

        Route::middleware(['role:admin', 'throttle:tenant-writes'])->group(function () {
            Route::patch('/', [OrganizationController::class, 'update']);

            Route::post('/monitors', [MonitorController::class, 'store']);
            Route::patch('/monitors/{monitor}', [MonitorController::class, 'update']);
            Route::delete('/monitors/{monitor}', [MonitorController::class, 'destroy']);
            Route::post('/monitors/{monitor}/pause', [MonitorController::class, 'pause']);
            Route::post('/monitors/{monitor}/resume', [MonitorController::class, 'resume']);

            Route::post('/maintenance', [MaintenanceController::class, 'store']);
            Route::patch('/maintenance/{maintenance}', [MaintenanceController::class, 'update']);
            Route::delete('/maintenance/{maintenance}', [MaintenanceController::class, 'destroy']);

            Route::post('/incidents', [IncidentController::class, 'store']);
            Route::post('/incidents/{incident}/updates', [IncidentController::class, 'addUpdate']);

            Route::post('/alert-channels', [AlertChannelController::class, 'store']);
            Route::patch('/alert-channels/{channel}', [AlertChannelController::class, 'update']);
            Route::delete('/alert-channels/{channel}', [AlertChannelController::class, 'destroy']);
        });

        Route::post('/monitors/{monitor}/check', [MonitorController::class, 'checkNow'])->middleware(['role:admin', 'throttle:check-now']);

        Route::middleware(['role:owner', 'throttle:tenant-writes'])->group(function () {
            Route::patch('/members/{membership}', [TeamController::class, 'updateMember'])->whereNumber('membership');
            Route::delete('/members/{membership}', [TeamController::class, 'removeMember'])->whereNumber('membership');
            Route::post('/invitations', [TeamController::class, 'invite'])->middleware('throttle:invitations');
            Route::delete('/invitations/{invitation}', [TeamController::class, 'revokeInvitation']);
        });
    });
});
