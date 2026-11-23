<?php

namespace App\Mail;

use App\Models\Incident;
use App\Models\Organization;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

class IncidentAlert extends Mailable
{
    public function __construct(
        public readonly Incident $incident,
        public readonly string $event,
        public readonly Organization $organization,
    ) {}

    public function envelope(): Envelope
    {
        $prefix = match ($this->event) {
            'opened' => 'DOWN',
            'resolved' => 'RESOLVED',
            default => 'FLAPPING',
        };

        return new Envelope(subject: "[{$prefix}] {$this->incident->title}");
    }

    public function content(): Content
    {
        return new Content(text: 'mail.incident-alert', with: [
            'incident' => $this->incident,
            'event' => $this->event,
            'organization' => $this->organization,
            'url' => rtrim((string) config('statuswatch.web_url'), '/').'/app/'.$this->organization->slug.'/incidents/'.$this->incident->id,
        ]);
    }
}
