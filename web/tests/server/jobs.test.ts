import { beforeEach, describe, expect, it } from "vitest";
import { T } from "@/server/db";
import { handleJob } from "@/server/jobs";
import { readJson, toResponse } from "@/server/respond";
import { sql } from "@/server/sql";
import { count, createMonitor, createOrg, db, services, useDatabase } from "./helpers";

const SECRET = "test-cron-secret-0123456789abcdef0123456789";

describe("scheduled jobs", () => {
  useDatabase();
  beforeEach(() => {
    process.env.CRON_SECRET = SECRET;
  });

  const run = (job: string, options: { authorization?: string | null; wait?: boolean; ip?: string } = {}) => {
    const deferred: (() => Promise<unknown>)[] = [];
    return handleJob(
      {
        job,
        authorization: options.authorization === undefined ? `Bearer ${SECRET}` : options.authorization,
        ip: options.ip ?? "198.51.100.1",
        wait: options.wait ?? false,
        defer: (w) => void deferred.push(w),
      },
      services,
    ).then((response) => ({ response, deferred }));
  };

  it("refuses callers without the exact secret and does no work", async () => {
    const org = await createOrg();
    await createMonitor(org.id, { next_check_at: new Date(Date.now() - 120_000) });
    for (const authorization of [null, "", "Bearer ", `Bearer ${SECRET}x`, SECRET, `bearer ${SECRET}`, `Bearer ${SECRET.slice(0, -1)}`]) {
      const { response, deferred } = await run("tick", { authorization, wait: true });
      expect(response.status).toBe(401);
      expect(deferred).toHaveLength(0);
    }
    expect(services.prober.calls).toBe(0);
  });

  it("stays closed when no strong secret is configured", async () => {
    for (const secret of ["", "short", "x".repeat(31)]) {
      process.env.CRON_SECRET = secret;
      expect((await run("tick", { authorization: `Bearer ${secret}` })).response.status).toBe(503);
    }
  });

  it("caps wrong guesses per address without locking out the real cron", async () => {
    for (let i = 0; i < 30; i++) expect((await run("tick", { authorization: "Bearer nope" })).response.status).toBe(401);
    expect((await run("tick", { authorization: "Bearer nope" })).response.status).toBe(429);
    expect((await run("tick")).response.status).toBe(202);
  });

  it("answers at once and does the work afterwards", async () => {
    const org = await createOrg();
    await createMonitor(org.id, { next_check_at: new Date(Date.now() - 120_000) });
    const { response, deferred } = await run("tick");
    expect(response).toMatchObject({ status: 202 });
    expect(await count("check_results")).toBe(0);
    for (const work of deferred) await work();
    expect(await count("check_results")).toBe(1);
  });

  it("runs each job and nothing else", async () => {
    for (const job of ["tick", "rollups", "prune"]) expect((await run(job, { wait: true })).response.status).toBe(200);
    for (const job of ["constructor", "__proto__", "toString", "nope", ""]) expect((await run(job, { wait: true })).response.status).toBe(404);
  });

  it("tells the database cron when a tick has something to do", async () => {
    const needed = async () => (await db.query<{ n: boolean }>(sql`SELECT ${sql([`"${process.env.DB_SCHEMA}".tick_needed()`] as unknown as TemplateStringsArray)} AS n`))[0].n;
    expect(await needed()).toBe(false);
    const org = await createOrg();
    const m = await createMonitor(org.id, { next_check_at: new Date(Date.now() - 5000) });
    expect(await needed()).toBe(true);
    await db.exec(sql`UPDATE ${T.monitors} SET is_paused = true WHERE id = ${m.id}`);
    expect(await needed()).toBe(false);
  });
});

describe("HTTP edge", () => {
  const post = (body: string, type = "application/json") => readJson(new Request("https://x.test/api/x", { method: "POST", body, headers: { "content-type": type } }));

  it("parses JSON and refuses anything else", async () => {
    expect(await post('{"a":1}')).toEqual({ body: { a: 1 } });
    expect(await post("{oops")).toMatchObject({ error: { status: 400 } });
    expect(await post("a=1", "application/x-www-form-urlencoded")).toMatchObject({ error: { status: 415 } });
    expect(await post('{"a":1}', "text/plain")).toMatchObject({ error: { status: 415 } });
    expect(await post(JSON.stringify("x".repeat(70_000)))).toMatchObject({ error: { status: 413 } });
  });

  it("sends strict headers on every response", () => {
    for (const response of [toResponse({ status: 200, body: {} }), toResponse({ status: 204 }), toResponse({ status: 500, body: { message: "Server Error" } })]) {
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
    }
  });
});
