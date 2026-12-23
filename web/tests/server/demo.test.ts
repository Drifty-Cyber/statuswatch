import { expect, it } from "vitest";
import { T } from "@/server/db";
import { DEMO_EMAIL, DEMO_SLUG, seedDemo } from "@/server/demo";
import { clearStatusPageCache } from "@/server/handlers/status-page";
import { sql } from "@/server/sql";
import { call, count, db, useDatabase } from "./helpers";

useDatabase();

it("seeds an organisation whose status page has history, once", async () => {
  clearStatusPageCache();
  const first = await seedDemo(db);
  expect(first.created).toBe(true);
  expect(await seedDemo(db)).toEqual({ created: false });
  expect(await count("organizations", sql`slug = ${DEMO_SLUG}`)).toBe(1);

  const { status, body } = await call("GET", `/status/${DEMO_SLUG}`);
  expect(status).toBe(200);
  expect(body.data.components.map((c: { name: string }) => c.name)).toEqual(["API", "Database proxy", "Website"]);
  expect(body.data.overall).toBe("partial_outage");
  expect(body.data.components[0].days.filter((d: { uptime: number | null }) => d.uptime !== null).length).toBeGreaterThanOrEqual(89);
  expect(body.data.maintenance).toHaveLength(1);
});

it("uses a random or a strong given password, stored only as a hash", async () => {
  await expect(seedDemo(db, { password: "too-short" })).rejects.toThrow("16 characters");
  const given = "a-long-demo-password-123";
  await seedDemo(db, { password: given });
  const [user] = await db.query<{ password_hash: string }>(sql`SELECT password_hash FROM ${T.users}`);
  expect(user.password_hash).not.toContain(given);
  expect((await call("POST", "/auth/login", { body: { email: DEMO_EMAIL, password: given } })).status).toBe(200);
  expect((await call("POST", "/auth/login", { body: { email: DEMO_EMAIL, password: "password" } })).status).toBe(422);
});

it("generates a different password every time", async () => {
  const one = await seedDemo(db);
  await db.exec(sql`DELETE FROM ${T.organizations}`);
  await db.exec(sql`DELETE FROM ${T.users}`);
  const two = await seedDemo(db);
  expect(one.created && two.created && one.password !== two.password && one.password.length >= 20).toBe(true);
});
