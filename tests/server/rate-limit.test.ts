import { describe, expect, it } from "vitest";
import { sha256 } from "@/server/crypto";
import { T } from "@/server/db";
import { HttpError } from "@/server/http";
import { enforceLimits, pruneLimits, type Limit } from "@/server/rate-limit";
import { sql } from "@/server/sql";
import { call, count, createUser, db, freezeTime, useDatabase } from "./helpers";

useDatabase();

const NOW = new Date("2026-03-01T12:00:00Z");
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const hit = (limits: Limit[], now = NOW) =>
  enforceLimits(db, limits, now).then(
    () => null,
    (error: unknown) => {
      if (!(error instanceof HttpError)) throw error;
      return error;
    },
  );

describe("enforceLimits", () => {
  const limit = { key: "k", max: 3, seconds: 60 };

  it("allows the maximum, then answers 429 with Retry-After", async () => {
    for (let i = 0; i < 3; i++) expect(await hit([limit])).toBeNull();

    const error = await hit([limit], later(15));

    expect(error?.status).toBe(429);
    expect(error?.headers).toEqual({ "Retry-After": "45" });
  });

  it("starts a new window at expiry, not before, and blocked hits do not extend it", async () => {
    for (let i = 0; i < 10; i++) await hit([limit], later(i));

    expect((await hit([limit], later(59.999)))?.headers).toEqual({ "Retry-After": "1" });
    expect(await hit([limit], later(60))).toBeNull();
  });

  it("stops at the first exceeded limit and leaves the later ones alone", async () => {
    const limits = [{ key: "caller", max: 1, seconds: 60 }, { key: "account", max: 5, seconds: 3600 }];
    for (let i = 0; i < 10; i++) await hit(limits);

    expect((await hit(limits))?.headers).toEqual({ "Retry-After": "60" });
    expect(await count("rate_limits", sql`key = ${sha256("account")} AND hits = 1`)).toBe(1);
  });

  it("lets exactly 5 of 30 parallel hits through a limit of 5", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => hit([{ key: "parallel", max: 5, seconds: 60 }])));

    expect(results.filter((r) => r === null)).toHaveLength(5);
  });

  it("does not deadlock when parallel requests list shared keys in opposite order", async () => {
    const x = { key: "x", max: 100, seconds: 60 };
    const y = { key: "y", max: 100, seconds: 60 };

    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => hit(i % 2 ? [x, y] : [y, x])));

    expect(results.every((r) => r === null)).toBe(true);
  });

  it("prunes only expired counters", async () => {
    await hit([{ key: "old", max: 1, seconds: 10 }, { key: "new", max: 1, seconds: 100 }]);

    expect(await pruneLimits(db, later(50))).toBe(1);
    expect(await count("rate_limits")).toBe(1);
  });

  it("stores keys hashed", async () => {
    await hit([{ key: "login:ip:198.51.100.7", max: 1, seconds: 60 }]);

    const rows = await db.query<{ key: string }>(sql`SELECT key FROM ${T.rate_limits}`);

    expect(rows).toEqual([{ key: sha256("login:ip:198.51.100.7") }]);
  });
});

describe("over the API", () => {
  const login = (email: string, ip: string) => call("POST", "/auth/login", { body: { email, password: "wrong-password" }, ip });

  it("keeps no email or IP in the table", async () => {
    await login("person@example.com", "203.0.113.5");

    const rows = await db.query<{ key: string }>(sql`SELECT key FROM ${T.rate_limits}`);

    expect(rows.length).toBeGreaterThan(0);
    for (const { key } of rows) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("opens the window again after a minute", async () => {
    freezeTime(NOW);
    for (let i = 0; i < 5; i++) await login("a@example.com", "203.0.113.1");
    expect((await login("a@example.com", "203.0.113.1")).headers?.["Retry-After"]).toBe("60");

    freezeTime(later(60));
    expect((await login("a@example.com", "203.0.113.1")).status).toBe(422);
  });

  it("does not let one address lock somebody else out of their account", async () => {
    freezeTime(NOW);
    // Forty minutes of steady guessing from one address.
    for (let i = 0; i < 40; i++) {
      freezeTime(later(i * 60));
      await login("victim@example.com", "203.0.113.66");
    }
    expect((await login("victim@example.com", "203.0.113.66")).status).toBe(429);
    expect((await login("victim@example.com", "198.51.100.20")).status).toBe(422);
  }, 60_000);

  it("caps an account at 100 attempts an hour from all addresses together", async () => {
    freezeTime(NOW);
    await login("slow@example.com", "203.0.113.1");
    // 98 more attempts from elsewhere, without hashing 98 passwords.
    const key = sha256(`login:email-hour:${sha256("slow@example.com")}`);
    expect(await db.exec(sql`UPDATE ${T.rate_limits} SET hits = 99 WHERE key = ${key}`)).toBe(1);

    expect((await login("slow@example.com", "203.0.113.2")).status).toBe(422);
    expect((await login("slow@example.com", "203.0.113.3")).status).toBe(429);
  });

  it("limits invitation guesses per IP across accounts", async () => {
    const accept = async (token: string) =>
      (await call("POST", "/invitations/accept", { token, body: { token: "z".repeat(64) }, ip: "203.0.113.9" })).status;
    const users = [await createUser(), await createUser(), await createUser()];

    for (let i = 0; i < 10; i++) expect(await accept(users[i % 2].token)).toBe(404);

    expect(await accept(users[2].token)).toBe(429);
  });

  it("lets only 5 parallel wrong logins from one address reach the password check", async () => {
    const results = await Promise.all(Array.from({ length: 15 }, () => login("burst@example.com", "203.0.113.1")));

    expect(results.filter((r) => r.status === 422)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(10);
  });
});
