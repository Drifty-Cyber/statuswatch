import "server-only";

/*
 * Every server setting, read from the environment in one place.
 * Secrets are never logged and never given a NEXT_PUBLIC_ name.
 */

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function text(name: string): string {
  return (process.env[name] ?? "").trim();
}

function schemaName(): string {
  const name = text("DB_SCHEMA") || "statuswatch";
  // Interpolated into SQL, so only plain identifiers; "public" is refused because Supabase exposes it.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name) || name === "public" || name.startsWith("pg_")) {
    throw new Error("DB_SCHEMA must be a plain lowercase name other than public.");
  }
  return name;
}

function webUrl(): string {
  const configured = text("WEB_URL");
  const vercel = text("VERCEL_PROJECT_PRODUCTION_URL");
  return (configured || (vercel ? `https://${vercel}` : "http://localhost:3102")).replace(/\/+$/, "");
}

export const INTERVALS = [30, 60];

function build() {
  const tickSeconds = int("CHECKS_TICK_SECONDS", 60, 5, 60);
  const minInterval = Math.max(int("MONITOR_MIN_INTERVAL_SECONDS", 60, 30, 60), tickSeconds);

  return {
    production: process.env.NODE_ENV === "production",
    schema: schemaName(),
    webUrl: webUrl(),
    sessionDays: 7,
    invitationDays: 7,
    /** Only for self-hosters monitoring their own intranet (ADR 0005). */
    allowPrivateNetworks: text("MONITOR_ALLOW_PRIVATE_NETWORKS") === "true",
    maxMonitorsPerOrg: int("MAX_MONITORS_PER_ORG", 50, 1, 5000),
    /** An interval shorter than the tick cannot be honoured, so the tick is also a floor. */
    minIntervalSeconds: minInterval,
    allowedIntervals: INTERVALS.filter((i) => i >= minInterval),
    checks: {
      tickSeconds,
      claimGraceSeconds: 15,
      concurrency: int("CHECKS_CONCURRENCY", 40, 1, 100),
      /** One organisation's share of the running checks, so slow targets cannot starve the others. */
      maxPerOrg: int("CHECKS_MAX_PER_ORG", 20, 1, 100),
      maxPerTick: int("CHECKS_MAX_PER_TICK", 500, 1, 10000),
      maxInFlight: int("CHECKS_MAX_IN_FLIGHT", 1000, 1, 100000),
      /** No new check starts after this much of a tick; what is left waits for the next one. */
      startBudgetMs: int("CHECKS_START_BUDGET_MS", 40_000, 100, 60_000),
      maxBodyBytes: 1024 * 1024,
      maxRedirects: 5,
      userAgent: "Statuswatch/1.0 (+uptime monitor)",
    },
    flapping: {
      threshold: int("FLAP_THRESHOLD", 4, 2, 100),
      windowMinutes: int("FLAP_WINDOW_MINUTES", 30, 1, 1440),
    },
    retention: {
      rawDays: int("RETENTION_RAW_DAYS", 7, 2, 90),
      hourlyDays: int("RETENTION_HOURLY_DAYS", 90, 31, 400),
      dailyDays: int("RETENTION_DAILY_DAYS", 400, 90, 2000),
      stateChangeDays: 30,
      batchSize: 5000,
    },
    alerts: {
      slackDriver: text("SLACK_DRIVER") === "http" ? ("http" as const) : ("log" as const),
      mailDriver: text("MAIL_DRIVER") === "smtp" ? ("smtp" as const) : ("log" as const),
      maxAttempts: 3,
      /** Sends per organisation and hour. Above it alerts wait, so nobody can use us to flood an inbox. */
      maxPerOrgHour: int("ALERTS_MAX_PER_ORG_HOUR", 200, 1, 100_000),
      postponeSeconds: 600,
      /** An alert this old is no longer news. */
      expireHours: 24,
      /** Earliest retry after a failed attempt; in practice the next tick picks it up. */
      backoffSeconds: [10, 60],
      leaseSeconds: 60,
    },
  };
}

export type Config = ReturnType<typeof build>;

type DeepPartial<T> = { [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K] };

let cached: Config | null = null;

export function config(): Config {
  return (cached ??= build());
}

/** Tests only: deep-merges overrides over the environment; call with nothing to reset. */
export function overrideConfig(overrides?: DeepPartial<Config>): void {
  if (process.env.NODE_ENV === "production") throw new Error("Not available in production.");
  if (!overrides) {
    cached = null;
    return;
  }
  const merge = (base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => {
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      out[key] =
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? merge(base[key] as Record<string, unknown>, value as Record<string, unknown>)
          : value;
    }
    return out;
  };
  cached = merge(config(), overrides as Record<string, unknown>) as Config;
}
