<?php

namespace App\Monitoring;

use App\Models\Monitor;

interface Prober
{
    public function probe(Monitor $monitor): ProbeResult;
}
