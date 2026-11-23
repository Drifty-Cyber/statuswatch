<?php

use App\Http\Controllers\AuthController;
use App\Http\Controllers\MonitorController;
use App\Http\Controllers\OrganizationController;
use App\Http\Controllers\TeamController;
use Illuminate\Support\Facades\Route;

Route::post('/auth/register', [AuthController::class, 'register'])->middleware('throttle:register');
Route::post('/auth/login', [AuthController::class, 'login'])->middleware('throttle:login');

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

        Route::middleware(['role:admin', 'throttle:tenant-writes'])->group(function () {
            Route::patch('/', [OrganizationController::class, 'update']);

            Route::post('/monitors', [MonitorController::class, 'store']);
            Route::patch('/monitors/{monitor}', [MonitorController::class, 'update']);
            Route::delete('/monitors/{monitor}', [MonitorController::class, 'destroy']);
            Route::post('/monitors/{monitor}/pause', [MonitorController::class, 'pause']);
            Route::post('/monitors/{monitor}/resume', [MonitorController::class, 'resume']);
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
