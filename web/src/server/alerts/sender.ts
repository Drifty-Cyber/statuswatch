import "server-only";
import { config } from "../config";
import { decrypt, encrypt } from "../crypto";
import { log } from "../log";
import type { Services } from "../services";
import type { AlertEvent } from "./outbox";

export type ChannelConfig = { email?: string; webhook_url?: string };
export type AlertChannelRow = { type: "email" | "slack"; config: string };
export type AlertIncident = { id: number; title: string; started_at: Date; resolved_at: Date | null };
export type AlertOrganization = { id: number; name: string; slug: string };

const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,200}$/;

/** A failure whose message is safe to store: it never holds a webhook URL or an address. */
class DeliveryError extends Error {}

export function sealConfig(value: ChannelConfig, organizationId: number): string {
  return encrypt(JSON.stringify(value), `alert_channel:${organizationId}`);
}

export function openConfig(sealed: string, organizationId: number): ChannelConfig {
  return JSON.parse(decrypt(sealed, `alert_channel:${organizationId}`)) as ChannelConfig;
}

/** Only Slack's own host: a webhook URL must never become an SSRF channel (ADR 0008). */
export function isSlackWebhook(url: string): boolean {
  if (!WEBHOOK.test(url)) return false;
  const parsed = new URL(url);
  return parsed.hostname === "hooks.slack.com" && !parsed.pathname.includes("..") && !parsed.pathname.includes("//");
}

/** Short and secret-free. Library messages can quote addresses or URLs, so only names and codes are kept. */
export function describeError(error: unknown): string {
  if (error instanceof DeliveryError) return error.message.slice(0, 255);
  const e = error as { name?: unknown; code?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" && /^[A-Z0-9_]{1,40}$/.test(e.code) ? ` ${e.code}` : "";
  return `${name}${code}`.slice(0, 255);
}

// Slack mrkdwn treats <, > and & as control characters.
function slackSafe(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function postSlack(services: Services, url: string, payload: { text: string }): Promise<void> {
  // Re-checked on every send: the only host the alert system ever calls is Slack's.
  if (!isSlackWebhook(url)) throw new DeliveryError("Slack webhook URL is not valid.");

  if (config().alerts.slackDriver !== "http") {
    log("info", "Slack alert (log driver)", { payload });
    return;
  }

  const response = await services.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new DeliveryError(`Slack returned HTTP ${response.status}.`);
}

/** For example "Thu, Dec 25, 1975 2:15 PM", in UTC. */
function dayDateTime(at: Date | null): string {
  if (!at) return "";
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(at);
  const time = part({ hour: "numeric", minute: "2-digit", hour12: true }).replace(/\s+/g, " ");
  return `${part({ weekday: "short" })}, ${part({ month: "short" })} ${at.getUTCDate()}, ${at.getUTCFullYear()} ${time}`;
}

export async function sendAlert(
  services: Services,
  channel: AlertChannelRow,
  incident: AlertIncident,
  event: AlertEvent,
  organization: AlertOrganization,
): Promise<void> {
  const target = openConfig(channel.config, organization.id);

  if (channel.type === "slack") {
    const emoji = event === "opened" ? ":red_circle:" : event === "resolved" ? ":large_green_circle:" : ":warning:";
    const text =
      event === "opened"
        ? incident.title
        : event === "resolved"
          ? `Resolved: ${incident.title}`
          : `Flapping: ${incident.title}. Alerts paused until it is stable.`;
    await postSlack(services, target.webhook_url ?? "", { text: slackSafe(`${emoji} [${organization.name}] ${text}`) });
    return;
  }

  const prefix = event === "opened" ? "DOWN" : event === "resolved" ? "RESOLVED" : "FLAPPING";
  const sentence =
    event === "opened"
      ? `Statuswatch confirmed this monitor is down at ${dayDateTime(incident.started_at)} UTC.`
      : event === "resolved"
        ? `This incident was resolved at ${dayDateTime(incident.resolved_at)} UTC.`
        : "This monitor keeps changing state. Further alerts are paused until it is stable.";
  const url = `${config().webUrl}/app/${organization.slug}/incidents/${incident.id}`;
  await services.mailer.send({
    to: target.email ?? "",
    subject: `[${prefix}] ${incident.title}`,
    text: `${organization.name}: ${incident.title}\n\n${sentence}\n\nDetails: ${url}\n`,
  });
}

export async function sendTest(services: Services, channel: AlertChannelRow, organization: AlertOrganization): Promise<void> {
  const target = openConfig(channel.config, organization.id);
  const text = `Test alert from Statuswatch for ${organization.name}. If you can read this, the channel works.`;

  if (channel.type === "slack") {
    await postSlack(services, target.webhook_url ?? "", { text: slackSafe(text) });
    return;
  }
  await services.mailer.send({ to: target.email ?? "", subject: "[TEST] Statuswatch alert channel", text });
}
