{{ $organization->name }}: {{ $incident->title }}

@if ($event === 'opened')
Statuswatch confirmed this monitor is down at {{ $incident->started_at->toDayDateTimeString() }} UTC.
@elseif ($event === 'resolved')
This incident was resolved at {{ $incident->resolved_at?->toDayDateTimeString() }} UTC.
@else
This monitor keeps changing state. Further alerts are paused until it is stable.
@endif

Details: {{ $url }}
