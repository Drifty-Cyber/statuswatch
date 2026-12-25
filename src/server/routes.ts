import "server-only";
import type { Role } from "@/lib/types";
import * as channels from "./handlers/alert-channels";
import * as auth from "./handlers/auth";
import * as dashboard from "./handlers/dashboard";
import * as incidents from "./handlers/incidents";
import * as maintenance from "./handlers/maintenance";
import * as monitors from "./handlers/monitors";
import * as organization from "./handlers/organization";
import * as statusPage from "./handlers/status-page";
import * as team from "./handlers/team";
import { sha256 } from "./crypto";
import type { ApiResponse, Ctx, TenantCtx, UserCtx } from "./http";
import type { Limit } from "./rate-limit";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Handler<C> = (ctx: C) => Promise<ApiResponse>;
type Limits<C> = (ctx: C) => Limit[];

export type Route =
  | { access: "public"; method: Method; pattern: string; handler: Handler<Ctx>; limits: Limits<Ctx> }
  | { access: "user"; method: Method; pattern: string; handler: Handler<UserCtx>; limits: Limits<UserCtx> }
  | { access: "tenant"; method: Method; pattern: string; role: Role; handler: Handler<TenantCtx>; limits: Limits<TenantCtx> };

const MINUTE = 60;
const HOUR = 3600;
const none = () => [];

/*
 * Guessable endpoints are capped per IP and per account (email), so neither a single IP
 * nor a botnet aimed at one account gets unlimited attempts.
 */
const limits = {
  register: (c: Ctx) => [{ key: `register:ip:${c.ip}`, max: 10, seconds: HOUR }],
  login: (c: Ctx) => {
    const email = sha256((typeof c.body.email === "string" ? c.body.email : "").trim().toLowerCase().slice(0, 300));
    return [
      { key: `login:ip:${c.ip}`, max: 20, seconds: MINUTE },
      { key: `login:email-ip:${email}:${c.ip}`, max: 5, seconds: MINUTE },
      { key: `login:email-ip-hour:${email}:${c.ip}`, max: 20, seconds: HOUR },
      // The whole account, from anywhere. One address alone cannot reach it and lock the owner out.
      { key: `login:email-hour:${email}`, max: 100, seconds: HOUR },
    ];
  },
  statusPage: (c: Ctx) => [{ key: `status:ip:${c.ip}`, max: 120, seconds: MINUTE }],
  acceptInvitation: (c: UserCtx) => [
    { key: `invite-accept:ip:${c.ip}`, max: 10, seconds: MINUTE },
    { key: `invite-accept:user:${c.user.id}`, max: 5, seconds: MINUTE },
  ],
  writes: (c: TenantCtx) => [{ key: `writes:user:${c.user.id}`, max: 60, seconds: MINUTE }],
  invite: (c: TenantCtx) => [
    { key: `writes:user:${c.user.id}`, max: 60, seconds: MINUTE },
    { key: `invitations:user:${c.user.id}`, max: 30, seconds: HOUR },
  ],
  // Every incident is an alert to each channel, so these are capped for the organisation as a whole.
  incident: (c: TenantCtx) => [
    { key: `writes:user:${c.user.id}`, max: 60, seconds: MINUTE },
    { key: `incidents:org:${c.tenant.organization.id}`, max: 20, seconds: HOUR },
  ],
  checkNow: (c: TenantCtx) => [
    // Scoped to the organisation, so an outsider's id cannot use up another tenant's allowance.
    { key: `check-now:${c.tenant.organization.id}:${c.params.id}`, max: 3, seconds: MINUTE },
    { key: `check-now:user:${c.user.id}`, max: 20, seconds: MINUTE },
  ],
  alertTest: (c: TenantCtx) => [
    { key: `alert-test:user:${c.user.id}`, max: 3, seconds: MINUTE },
    { key: `alert-test:org-hour:${c.tenant.organization.id}`, max: 20, seconds: HOUR },
  ],
};

const pub = (method: Method, pattern: string, handler: Handler<Ctx>, limit: Limits<Ctx>): Route => ({ access: "public", method, pattern, handler, limits: limit });
const user = (method: Method, pattern: string, handler: Handler<UserCtx>, limit: Limits<UserCtx> = none): Route => ({ access: "user", method, pattern, handler, limits: limit });
const tenant = (method: Method, pattern: string, role: Role, handler: Handler<TenantCtx>, limit: Limits<TenantCtx> = none): Route => ({
  access: "tenant",
  method,
  pattern: `/orgs/:organization${pattern}`,
  role,
  handler,
  limits: limit,
});

/** Every endpoint, with who may call it. There is no other way into the handlers. */
export const routes: Route[] = [
  pub("POST", "/auth/register", auth.register, limits.register),
  pub("POST", "/auth/login", auth.login, limits.login),
  pub("GET", "/status/:slug", statusPage.show, limits.statusPage),

  user("POST", "/auth/logout", auth.logout),
  user("GET", "/me", auth.me),
  user("POST", "/invitations/accept", auth.acceptInvitation, limits.acceptInvitation),

  tenant("GET", "", "member", organization.show),
  tenant("PATCH", "", "admin", organization.update, limits.writes),

  tenant("GET", "/dashboard", "member", dashboard.show),

  tenant("GET", "/monitors", "member", monitors.index),
  tenant("POST", "/monitors", "admin", monitors.store, limits.writes),
  tenant("GET", "/monitors/:id", "member", monitors.show),
  tenant("PATCH", "/monitors/:id", "admin", monitors.update, limits.writes),
  tenant("DELETE", "/monitors/:id", "admin", monitors.destroy, limits.writes),
  tenant("GET", "/monitors/:id/results", "member", monitors.results),
  tenant("POST", "/monitors/:id/pause", "admin", monitors.pause, limits.writes),
  tenant("POST", "/monitors/:id/resume", "admin", monitors.resume, limits.writes),
  tenant("POST", "/monitors/:id/check", "admin", monitors.checkNow, limits.checkNow),

  tenant("GET", "/maintenance", "member", maintenance.index),
  tenant("POST", "/maintenance", "admin", maintenance.store, limits.writes),
  tenant("PATCH", "/maintenance/:id", "admin", maintenance.update, limits.writes),
  tenant("DELETE", "/maintenance/:id", "admin", maintenance.destroy, limits.writes),

  tenant("GET", "/incidents", "member", incidents.index),
  tenant("POST", "/incidents", "admin", incidents.store, limits.incident),
  tenant("GET", "/incidents/:id", "member", incidents.show),
  tenant("POST", "/incidents/:id/updates", "admin", incidents.addUpdate, limits.writes),

  tenant("GET", "/alert-channels", "member", channels.index),
  tenant("POST", "/alert-channels", "admin", channels.store, limits.writes),
  tenant("PATCH", "/alert-channels/:id", "admin", channels.update, limits.writes),
  tenant("DELETE", "/alert-channels/:id", "admin", channels.destroy, limits.writes),
  tenant("POST", "/alert-channels/:id/test", "admin", channels.test, limits.alertTest),

  tenant("GET", "/members", "member", team.members),
  tenant("PATCH", "/members/:id", "owner", team.updateMember, limits.writes),
  tenant("DELETE", "/members/:id", "owner", team.removeMember, limits.writes),
  tenant("POST", "/invitations", "owner", team.invite, limits.invite),
  tenant("DELETE", "/invitations/:id", "owner", team.revokeInvitation, limits.writes),
];
