import { beforeEach, describe, expect, it, vi } from "vitest";
import PublicStatusPage from "@/app/status/[slug]/page";
import { GET as statusBusy } from "@/app/status/[slug]/busy/route";
import { signIn } from "@/app/auth-actions";
import { load } from "@/lib/api";
import { busyPath, busyResponse } from "@/lib/busy";
import { handleApi } from "@/server/api";
import { T } from "@/server/db";
import { sql } from "@/server/sql";
import { createOrg, db, orgWithMember, useDatabase } from "./helpers";

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined, deleted: 0 }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => (cookie.token ? { value: cookie.token } : undefined), set: () => {}, delete: () => void cookie.deleted++ }),
}));
vi.mock("@/server/api", async (original) => {
  const real = await original<typeof import("@/server/api")>();
  return { ...real, handleApi: vi.fn(real.handleApi) };
});

useDatabase();
beforeEach(() => {
  cookie.token = undefined;
  cookie.deleted = 0;
});

/** Where a page redirects to, or the error it fails with. */
const outcome = async (render: () => Promise<unknown>): Promise<string> => {
  try {
    await render();
    return "rendered";
  } catch (error) {
    const digest = String((error as { digest?: string }).digest ?? "");
    return digest.startsWith("NEXT_REDIRECT") ? digest.split(";")[2] : `error: ${(error as Error).message}`;
  }
};
/** Fills every counter that exists, so the next hit is over its limit. */
const useUpLimits = () => db.exec(sql`UPDATE ${T.rate_limits} SET hits = 100000`);

describe("pages over a rate limit", () => {
  it("sends status page readers to a 429, not a server error", async () => {
    const org = await createOrg();
    const visit = () => outcome(() => PublicStatusPage({ params: Promise.resolve({ slug: org.slug }) }));
    expect(await visit()).toBe("rendered");
    await useUpLimits();
    expect(await visit()).toBe(`/status/${org.slug}/busy`);

    const response = await statusBusy(new Request("https://statuswatch.test/"), { params: Promise.resolve({ slug: org.slug }) });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain(`href="/status/${org.slug}"`);
  });

  it("does not sign anybody out over a limit or a fault", async () => {
    const { org, token } = await orgWithMember();
    cookie.token = token;
    const path = `/orgs/${org.slug}`;
    const visit = () => outcome(() => load(path, `/app/${org.slug}`));
    expect(await visit()).toBe("rendered");
    await useUpLimits();
    expect(await visit()).toBe(busyPath(`/app/${org.slug}`));

    vi.mocked(handleApi).mockResolvedValueOnce({ status: 500, body: { message: "Server Error" } });
    expect(await visit()).toBe(`error: API ${path} returned 500`);
    expect(cookie.deleted).toBe(0);

    await db.exec(sql`DELETE FROM ${T.api_tokens}`);
    expect(await visit()).toBe(`/login?next=${encodeURIComponent(`/app/${org.slug}`)}`);
  });

  it("blames the password only when the password was refused", async () => {
    const form = new FormData();
    form.set("email", "somebody@example.com");
    form.set("password", "not the password");
    expect(await signIn({}, form)).toEqual({ error: "Email or password is incorrect." });
    vi.mocked(handleApi).mockResolvedValueOnce({ status: 500, body: { message: "Server Error" } });
    expect(await signIn({}, form)).toEqual({ error: "Server Error" });
    await useUpLimits();
    expect(await signIn({}, form)).toEqual({ error: "Too many requests. Please wait a minute and try again." });
  });

  it("links back only within this site, and escapes the address", async () => {
    for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)", null]) {
      expect(await busyResponse(bad).text()).toContain('href="/"');
    }
    const html = await busyResponse('/x"><script>alert(1)</script>').text();
    expect(html).not.toContain("<script");
    expect(html).toContain("&#34;&#62;&#60;script");
  });
});
