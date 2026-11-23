<?php

namespace App\Support\Net;

interface Resolver
{
    /**
     * Every A and AAAA address for the host. Empty when it does not resolve.
     *
     * @return list<string>
     */
    public function resolve(string $host): array;
}
