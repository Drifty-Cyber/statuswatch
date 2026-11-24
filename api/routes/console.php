<?php

use Illuminate\Support\Facades\Schedule;

// One dispatcher at a time across all servers; it ticks every few seconds inside the minute.
Schedule::command('monitors:dispatch')->everyMinute()->withoutOverlapping(2)->onOneServer()->runInBackground();

Schedule::command('rollups:run')->hourlyAt(2)->withoutOverlapping()->onOneServer();
Schedule::command('retention:prune')->dailyAt('03:17')->withoutOverlapping()->onOneServer();
