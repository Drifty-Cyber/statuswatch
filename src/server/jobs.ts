import "server-only";
import { safeEqual } from "./crypto";
import { HttpError, notFound, type ApiResponse } from "./http";
import { log, report } from "./log";
import { pruneHistory, runRollups } from "./monitoring/rollups";
import { tick } from "./monitoring/runner";
import { enforceLimits } from "./rate-limit";
import type { Services } from "./services";

const JOBS: Record<string, (services: Services) => Promise<unknown>> = {
  tick: (s) => tick(s),
  rollups: (s) => runRollups(s.db, new Date()),
  prune: async (s) => {
    // Fill any hours a missed or failed rollup left out, long before their raw rows expire.
    await runRollups(s.db, new Date(), 72, 4);
    return pruneHistory(s.db, new Date());
  },
};

type JobRequest = { job: string; authorization: string | null; ip: string; wait: boolean; defer: (work: () => Promise<unknown>) => void };

/**
 * Entry for the database's cron. Only a caller holding CRON_SECRET gets in; without a configured
 * secret of at least 32 characters the endpoint is closed. By default it answers 202 at once and
 * works after the response, because pg_net should not hold a request open for a whole tick.
 */
export async function handleJob(request: JobRequest, services: Services): Promise<ApiResponse> {
  try {
    const secret = (process.env.CRON_SECRET ?? "").trim();
    if (secret.length < 32) {
      log("error", "CRON_SECRET is missing or shorter than 32 characters; scheduled jobs are refused.");
      throw new HttpError(503, "Scheduled jobs are not configured.");
    }
    if (!safeEqual(request.authorization ?? "", `Bearer ${secret}`)) {
      await enforceLimits(services.db, [{ key: `cron:ip:${request.ip}`, max: 30, seconds: 60 }], new Date());
      throw new HttpError(401, "Unauthenticated.");
    }

    const job = Object.hasOwn(JOBS, request.job) ? JOBS[request.job] : undefined;
    if (!job) throw notFound();
    if (request.wait) return { status: 200, body: { data: await job(services) } };

    request.defer(async () => {
      try {
        await job(services);
      } catch (error) {
        report(error, `job ${request.job}`);
      }
    });
    return { status: 202, body: { message: "Started." } };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { message: error.message }, headers: error.headers };
    report(error, `job ${request.job.slice(0, 40)}`);
    return { status: 500, body: { message: "Server Error" } };
  }
}
