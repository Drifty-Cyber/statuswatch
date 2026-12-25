import "server-only";
import { deliverDueAlerts } from "../alerts/outbox";
import { config } from "../config";
import { T } from "../db";
import { log, report } from "../log";
import type { ProbeTarget } from "../net/prober";
import type { Services } from "../services";
import { sql } from "../sql";
import { anyUnclaimed, claimConfirmation, claimConfirmations, claimDue, claimOne, inFlight } from "./dispatcher";
import { recordResult, type Recorded } from "./result-processor";
import { tickTime } from "./slots";

type Work = { id: number; lease: Date; scheduledFor: Date | null; confirmation: boolean };

/** One probe of one claimed monitor, and everything that follows from it. */
export async function runCheck(services: Services, work: Work): Promise<Recorded | null> {
  const { db, prober } = services;
  const now = new Date();
  const until = new Date(now.getTime() + config().checks.claimGraceSeconds * 1000);

  // Reads the monitor and renews the lease in one step. Without our lease the claim ran out while it
  // waited, or somebody else has done the check: then there is nothing left to do here.
  const mine = work.confirmation ? sql`confirm_claimed_until = ${work.lease} AND confirm_due_at IS NOT NULL` : sql`claimed_until = ${work.lease}`;
  const [m] = await db.query<ProbeTarget & { id: number; organization_id: number; claimed_until: Date; confirm_claimed_until: Date }>(sql`
    UPDATE ${T.monitors} SET
      claimed_until = CASE WHEN ${work.confirmation}::boolean THEN claimed_until ELSE ${until}::timestamptz + make_interval(secs => timeout_seconds) END,
      confirm_claimed_until = CASE WHEN ${work.confirmation}::boolean THEN ${until}::timestamptz + make_interval(secs => timeout_seconds) ELSE confirm_claimed_until END
    WHERE id = ${work.id} AND is_paused = false AND ${mine}
    RETURNING id, organization_id, claimed_until, confirm_claimed_until, type, url, host, port, method, keyword, keyword_mode, expected_status_min, expected_status_max, timeout_seconds`);

  if (!m) {
    await db.exec(sql`UPDATE ${T.monitors} SET claimed_until = NULL, confirm_due_at = NULL, confirm_claimed_until = NULL WHERE id = ${work.id} AND is_paused`);
    return null;
  }

  const result = await prober.probe(m);
  return recordResult(db, { id: m.id, organizationId: m.organization_id }, result, {
    scheduledFor: work.scheduledFor,
    confirmation: work.confirmation,
    lease: work.confirmation ? m.confirm_claimed_until : m.claimed_until,
    at: new Date(),
  });
}

/** A check, plus the confirmation it may call for, straight away unless time is up. Returns the number of probes. */
async function checkAndConfirm(services: Services, work: Work, confirmUntil: number): Promise<number> {
  const recorded = await runCheck(services, work);
  if (!recorded?.confirmationQueued || Date.now() >= confirmUntil) return 1; // Still owed: a later tick claims it.
  const claim = await claimConfirmation(services.db, work.id, new Date());
  if (!claim) return 1;
  await runCheck(services, { ...claim, scheduledFor: null, confirmation: true });
  return 2;
}

/** "Check now" and the first check of a new monitor. False when one is already running. */
export async function checkMonitorNow(services: Services, monitorId: number): Promise<boolean> {
  const claim = await claimOne(services.db, monitorId, new Date());
  if (!claim) return false;
  await checkAndConfirm(services, { ...claim, scheduledFor: null, confirmation: false }, Infinity);
  await deliverDueAlerts(services);
  return true;
}

export type TickReport = { claimed: number; probes: number; errors: number; skippedBacklog: boolean; maxLagMs: number; alerts: Awaited<ReturnType<typeof deliverDueAlerts>> };

/**
 * One wake-up of the scheduler (ADR 0009). Claims small batches as workers become free, so nothing
 * is claimed that this function cannot start soon, and stops claiming when its time budget ends;
 * whatever is left stays due for the next tick. Safe to run many times at once.
 */
export async function tick(services: Services, now = new Date()): Promise<TickReport> {
  const { checks } = config();
  const { db } = services;
  const started = Date.now();
  const startUntil = started + checks.startBudgetMs;
  const confirmUntil = startUntil + 15_000;
  const dueAt = tickTime(now, checks.tickSeconds);
  const result = { claimed: 0, probes: 0, errors: 0, skippedBacklog: false, maxLagMs: 0 };

  const running = await inFlight(db, now);
  if (running >= checks.maxInFlight) {
    log("warn", "Check dispatch paused: too many checks in flight", { running });
    result.skippedBacklog = true;
  } else {
    const queue: Work[] = [];
    let idle = 0;
    let refill: Promise<void> | null = null;
    let drained = false;
    let active = 0;
    let finished = 0;
    let onFinish: (() => void) | null = null;

    // Claims no more than the idle workers can start at once, so a claim never waits in a queue.
    const claimMore = async () => {
      if (Date.now() >= startUntil) {
        drained = true;
        return;
      }
      const finishedBefore = finished;
      // At most half for owed confirmations, so a pile of them cannot stop the regular checks.
      const owed = await claimConfirmations(db, new Date(), Math.ceil(idle / 2));
      for (const claim of owed) queue.push({ ...claim, scheduledFor: null, confirmation: true });

      const limit = Math.min(Math.max(idle - owed.length, 1), checks.maxPerTick - result.claimed);
      const rows = limit > 0 ? await claimDue(db, dueAt, new Date(), limit) : [];
      result.claimed += rows.length;
      for (const row of rows) {
        result.maxLagMs = Math.max(result.maxLagMs, dueAt.getTime() - row.scheduled_for.getTime());
        queue.push({ id: row.id, lease: row.lease, scheduledFor: row.scheduled_for, confirmation: false });
      }
      if (owed.length + rows.length > 0) return;

      // Nothing to claim. If checks are still due, their organisations are running their full share:
      // wait for one of our checks to end, which frees a place, instead of asking again and again.
      // With none of ours running, another instance holds those places, and it will use them.
      if (result.claimed >= checks.maxPerTick || !(await anyUnclaimed(db, dueAt, new Date()))) drained = true;
      else if (finished !== finishedBefore) return; // One ended meanwhile: try again now.
      else if (active === 0) drained = true;
      else await new Promise<void>((resolve) => (onFinish = resolve));
    };

    const worker = async () => {
      for (;;) {
        idle++;
        try {
          while (queue.length === 0 && !drained) {
            // Workers share one refill; it starts a moment later, once every idle worker is counted.
            refill ??= Promise.resolve().then(claimMore).finally(() => (refill = null));
            await refill;
          }
        } finally {
          idle--;
        }
        const work = queue.shift();
        if (!work) return;
        active++;
        try {
          // Awaited first: "+= await" would read the old total before the other workers added theirs.
          const probes = await checkAndConfirm(services, work, confirmUntil);
          result.probes += probes;
        } catch (error) {
          result.errors++;
          report(error, `check of monitor ${work.id}`);
        } finally {
          active--;
          finished++;
          onFinish?.();
          onFinish = null;
        }
      }
    };

    // allSettled: a failed claim in one worker must not abandon checks other workers are running.
    const settled = await Promise.allSettled(Array.from({ length: checks.concurrency }, worker));
    const failure = settled.find((s) => s.status === "rejected");
    if (failure) {
      result.errors++;
      report(failure.reason, "claiming due monitors");
    }
  }

  const alerts = await deliverDueAlerts(services, { limit: 1000, stopStartingAt: started + 90_000 });
  const summary = { ...result, alerts };
  if (result.claimed > 0 || result.errors > 0) log("info", "Tick finished", { ...summary, ms: Date.now() - started });
  return summary;
}
