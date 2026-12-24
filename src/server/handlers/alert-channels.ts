import "server-only";
import { describeError, isSlackWebhook, openConfig, sealConfig, sendTest, type AlertChannelRow, type ChannelConfig } from "../alerts/sender";
import { T } from "../db";
import { HttpError, idParam, noContent, notFound, ok, type ApiResponse, type TenantCtx } from "../http";
import { log } from "../log";
import { sql } from "../sql";
import type { TenantDb } from "../tenancy";
import { Input } from "../validate";

const TYPES = ["email", "slack"] as const;
const MAX_CHANNELS = 20;

type Row = AlertChannelRow & { id: number; name: string; enabled: boolean };

const COLUMNS = sql`id, type, name, config, enabled`;

/** The webhook URL is a secret: never sent back after it is saved. */
function present(c: Row, organizationId: number) {
  let target = "https://hooks.slack.com/services/****";
  if (c.type === "email") {
    try {
      target = openConfig(c.config, organizationId).email ?? "";
    } catch {
      // One unreadable row must not hide the others, or block its own deletion.
      target = "";
    }
  }
  return { id: c.id, type: c.type, name: c.name, enabled: c.enabled, target };
}

function readConfig(input: Input, type: Row["type"]): ChannelConfig {
  if (type === "email") return { email: input.email("email", { required: true }) };
  const url = input.string("webhook_url", { required: true, max: 300 });
  if (url !== undefined && !isSlackWebhook(url)) {
    input.fail("webhook_url", "Enter a Slack incoming webhook URL (https://hooks.slack.com/services/...).");
  }
  return { webhook_url: url };
}

async function find(db: TenantDb, id: number, lock = false): Promise<Row> {
  const [row] = await db.query<Row>(sql`
    SELECT ${COLUMNS} FROM ${T.alert_channels} WHERE id = ${id} AND organization_id = ${db.org} ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row) throw notFound();
  return row;
}

export async function index({ tenant }: TenantCtx): Promise<ApiResponse> {
  const { db } = tenant;
  const rows = await db.query<Row>(sql`SELECT ${COLUMNS} FROM ${T.alert_channels} WHERE organization_id = ${db.org} ORDER BY id`);
  return ok(rows.map((row) => present(row, db.orgId)));
}

export async function store({ tenant, body }: TenantCtx): Promise<ApiResponse> {
  const row = await tenant.db.tx(async (db) => {
    // Serialises creation within the organisation, so parallel requests cannot pass the limit.
    await db.query(sql`SELECT 1 FROM ${T.organizations} WHERE id = ${db.org} FOR UPDATE`);
    const [{ n }] = await db.query<{ n: number }>(sql`SELECT count(*) AS n FROM ${T.alert_channels} WHERE organization_id = ${db.org}`);
    if (n >= MAX_CHANNELS) throw new HttpError(422, "Alert channel limit reached.");

    const input = new Input(body);
    const type = input.oneOf("type", TYPES, { required: true });
    const name = input.string("name", { required: true, max: 120 });
    const enabled = input.bool("enabled") ?? true;
    const channelConfig = type ? readConfig(input, type) : {};
    input.done();

    const [created] = await db.query<Row>(sql`
      INSERT INTO ${T.alert_channels} (organization_id, type, name, config, enabled)
      VALUES (${db.org}, ${type}, ${name}, ${sealConfig(channelConfig, db.orgId)}, ${enabled})
      RETURNING ${COLUMNS}`);
    return created;
  });
  return ok(present(row, tenant.db.orgId), 201);
}

export async function update(ctx: TenantCtx): Promise<ApiResponse> {
  const id = idParam(ctx);
  const row = await ctx.tenant.db.tx(async (db) => {
    const current = await find(db, id, true);

    const input = new Input(ctx.body);
    const name = input.string("name", { max: 120 });
    const enabled = input.bool("enabled");
    // The type is fixed at creation; a new target is validated against it.
    const channelConfig = input.has("email") || input.has("webhook_url") ? readConfig(input, current.type) : null;
    input.done();

    const [updated] = await db.query<Row>(sql`
      UPDATE ${T.alert_channels} SET
        name = ${name ?? current.name},
        enabled = ${enabled ?? current.enabled},
        config = ${channelConfig ? sealConfig(channelConfig, db.orgId) : current.config}
      WHERE id = ${id} AND organization_id = ${db.org}
      RETURNING ${COLUMNS}`);
    return updated;
  });
  return ok(present(row, ctx.tenant.db.orgId));
}

export async function destroy(ctx: TenantCtx): Promise<ApiResponse> {
  const { db } = ctx.tenant;
  const deleted = await db.exec(sql`DELETE FROM ${T.alert_channels} WHERE id = ${idParam(ctx)} AND organization_id = ${db.org}`);
  if (deleted === 0) throw notFound();
  return noContent();
}

export async function test(ctx: TenantCtx): Promise<ApiResponse> {
  const channel = await find(ctx.tenant.db, idParam(ctx));
  try {
    await sendTest(ctx.services, channel, ctx.tenant.organization);
  } catch (error) {
    // Only the error's kind: details could quote the address or the webhook URL.
    log("warn", "Test alert failed", { alert_channel_id: channel.id, error: describeError(error) });
    return { status: 502, body: { message: "The test alert could not be delivered." } };
  }
  return { status: 200, body: { message: "Test alert sent." } };
}
