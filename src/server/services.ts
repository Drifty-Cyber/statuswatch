import "server-only";
import { SmtpOrLogMailer, type Mailer } from "./alerts/mailer";
import { config } from "./config";
import { getDb, type Db } from "./db";
import { NetworkProber, type Prober } from "./net/prober";
import { dnsResolver, TargetGuard } from "./net/target-guard";

/** Everything that touches the outside world, so tests can replace it. */
export type Services = {
  db: Db;
  guard: TargetGuard;
  prober: Prober;
  mailer: Mailer;
  /** Used only for Slack webhooks. */
  fetch: typeof fetch;
};

export function getServices(): Services {
  const { checks, allowPrivateNetworks } = config();
  const guard = new TargetGuard(dnsResolver, allowPrivateNetworks);
  return {
    db: getDb(),
    guard,
    prober: new NetworkProber(guard, { maxBodyBytes: checks.maxBodyBytes, maxRedirects: checks.maxRedirects, userAgent: checks.userAgent }),
    mailer: new SmtpOrLogMailer(),
    fetch: globalThis.fetch,
  };
}
