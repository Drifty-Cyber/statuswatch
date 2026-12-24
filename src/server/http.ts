import "server-only";
import type { Role } from "@/lib/types";
import type { Services } from "./services";
import type { TenantDb } from "./tenancy";

/** What a request looks like once it is inside the app, whether it came over HTTP or from a page. */
export type ApiRequest = {
  method: string;
  /** Without the /api prefix, for example /orgs/acme/monitors. */
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  token?: string | null;
  /** The visitor's address as vouched for by the platform (client-ip.ts), used for rate limits. */
  ip: string;
  /** Runs work after the response is sent (Next's after()); tests run it inline. */
  defer?: (work: () => Promise<unknown>) => void;
};

export type ApiResponse = { status: number; body?: unknown; headers?: Record<string, string> };

export type User = { id: number; name: string; email: string; tokenId: number };

export type OrganizationRow = {
  id: number;
  slug: string;
  name: string;
  status_page_title: string | null;
  status_page_public: boolean;
};

export type Tenant = { db: TenantDb; organization: OrganizationRow; role: Role };

/** Base context. Public handlers get only this. */
export type Ctx = {
  req: ApiRequest;
  services: Services;
  /** Matched :name path segments. Segments ending in "id" are already checked to be digits. */
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, unknown>;
  ip: string;
  now: Date;
  defer: (work: () => Promise<unknown>) => void;
};

export type UserCtx = Ctx & { user: User };
export type TenantCtx = UserCtx & { tenant: Tenant };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors?: Record<string, string[]>,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const notFound = () => new HttpError(404, "Not Found");

export function invalid(errors: Record<string, string>): HttpError {
  const list = Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, [v]]));
  return new HttpError(422, Object.values(errors)[0] ?? "The given data was invalid.", list);
}

export function ok(data: unknown, status = 200): ApiResponse {
  return { status, body: { data } };
}

export const noContent = (): ApiResponse => ({ status: 204 });

/** A numeric path parameter; the router has already checked its format. */
export function idParam(ctx: Ctx, name = "id"): number {
  return Number(ctx.params[name]);
}
