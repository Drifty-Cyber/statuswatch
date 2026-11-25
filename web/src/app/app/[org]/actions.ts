"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { FormState } from "@/components/action-form";
import { api, firstError, type ApiResult } from "@/lib/api";
import { apiPath, isId, isSlug, utcInputToIso } from "@/lib/paths";
import { requireSession } from "@/lib/session";

/*
 * Every action re-validates its bound slug and ids before building an API path,
 * and the API re-checks membership, role and tenant on every call.
 */

function text(formData: FormData, name: string, max: number): string {
  return String(formData.get(name) ?? "").trim().slice(0, max);
}

function int(formData: FormData, name: string): number | undefined {
  const raw = String(formData.get(name) ?? "").trim();
  return /^\d{1,6}$/.test(raw) ? Number(raw) : undefined;
}

async function guard(org: string, ...ids: string[]): Promise<void> {
  if (!isSlug(org) || ids.some((id) => !isId(id))) {
    throw new Error("Invalid request");
  }
  await requireSession(`/app/${org}`);
}

function failed(result: ApiResult<unknown>): FormState | null {
  if (result.ok) return null;
  if (result.error.status === 401) redirect("/login");
  if (result.error.status === 403) return { error: "Your role does not allow this." };
  return { error: firstError(result.error) };
}

function monitorBody(formData: FormData): Record<string, unknown> {
  const type = text(formData, "type", 10);
  const body: Record<string, unknown> = {
    name: text(formData, "name", 120),
    type,
    interval_seconds: int(formData, "interval_seconds"),
    timeout_seconds: int(formData, "timeout_seconds"),
    failure_threshold: int(formData, "failure_threshold"),
    recovery_threshold: int(formData, "recovery_threshold"),
    is_public: formData.get("is_public") === "on",
  };

  if (type === "tcp") {
    body.host = text(formData, "host", 253);
    body.port = int(formData, "port");
  } else {
    body.url = text(formData, "url", 2048);
    body.expected_status_min = int(formData, "expected_status_min");
    body.expected_status_max = int(formData, "expected_status_max");
    if (type === "http") body.method = text(formData, "method", 8) || "GET";
    if (type === "keyword") {
      body.keyword = text(formData, "keyword", 200);
      body.keyword_mode = text(formData, "keyword_mode", 10) || "present";
    }
  }

  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}

export async function createMonitor(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const result = await api<{ data: { id: number } }>(apiPath("orgs", org, "monitors"), { method: "POST", body: monitorBody(formData) });
  const error = failed(result);
  if (error || !result.ok) return error ?? {};
  redirect(`/app/${org}/monitors/${result.data.data.id}`);
}

export async function updateMonitor(org: string, id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org, id);
  const error = failed(await api(apiPath("orgs", org, "monitors", id), { method: "PATCH", body: monitorBody(formData) }));
  if (error) return error;
  revalidatePath(`/app/${org}/monitors/${id}`);
  return { notice: "Saved." };
}

export async function monitorCommand(org: string, id: string, command: "pause" | "resume" | "check" | "delete"): Promise<FormState> {
  await guard(org, id);
  if (!["pause", "resume", "check", "delete"].includes(command)) return { error: "Unknown action." };

  const result =
    command === "delete"
      ? await api(apiPath("orgs", org, "monitors", id), { method: "DELETE" })
      : await api(apiPath("orgs", org, "monitors", id, command), { method: "POST" });

  const error = failed(result);
  if (error) return error;
  if (command === "delete") redirect(`/app/${org}`);
  revalidatePath(`/app/${org}/monitors/${id}`);
  return { notice: command === "check" ? "Check queued." : "Done." };
}

export async function createIncident(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const monitorId = text(formData, "monitor_id", 20);
  const result = await api<{ data: { id: number } }>(apiPath("orgs", org, "incidents"), {
    method: "POST",
    body: {
      title: text(formData, "title", 160),
      message: text(formData, "message", 5000),
      impact: text(formData, "impact", 10) || "minor",
      is_public: formData.get("is_public") === "on",
      ...(isId(monitorId) ? { monitor_id: Number(monitorId) } : {}),
    },
  });
  const error = failed(result);
  if (error || !result.ok) return error ?? {};
  redirect(`/app/${org}/incidents/${result.data.data.id}`);
}

export async function addIncidentUpdate(org: string, id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org, id);
  const error = failed(
    await api(apiPath("orgs", org, "incidents", id, "updates"), {
      method: "POST",
      body: { status: text(formData, "status", 20), message: text(formData, "message", 5000) },
    }),
  );
  if (error) return error;
  revalidatePath(`/app/${org}/incidents/${id}`);
  return { notice: "Update posted." };
}

export async function createMaintenance(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const startsAt = utcInputToIso(formData.get("starts_at"));
  const endsAt = utcInputToIso(formData.get("ends_at"));
  if (!startsAt || !endsAt) return { error: "Enter a start and end time." };

  const monitorIds = formData.getAll("monitor_ids").map(String).filter(isId).map(Number).slice(0, 200);
  const error = failed(
    await api(apiPath("orgs", org, "maintenance"), {
      method: "POST",
      body: { title: text(formData, "title", 160), description: text(formData, "description", 2000) || null, starts_at: startsAt, ends_at: endsAt, monitor_ids: monitorIds },
    }),
  );
  if (error) return error;
  revalidatePath(`/app/${org}/maintenance`);
  return { notice: "Maintenance scheduled." };
}

export async function deleteMaintenance(org: string, id: string): Promise<FormState> {
  await guard(org, id);
  const error = failed(await api(apiPath("orgs", org, "maintenance", id), { method: "DELETE" }));
  if (error) return error;
  revalidatePath(`/app/${org}/maintenance`);
  return { notice: "Deleted." };
}

export async function createChannel(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const type = text(formData, "type", 10);
  const body: Record<string, unknown> = { type, name: text(formData, "name", 120) };
  if (type === "slack") body.webhook_url = text(formData, "webhook_url", 300);
  else body.email = text(formData, "email", 254);

  const error = failed(await api(apiPath("orgs", org, "alert-channels"), { method: "POST", body }));
  if (error) return error;
  revalidatePath(`/app/${org}/alerts`);
  return { notice: "Channel added." };
}

export async function channelCommand(org: string, id: string, command: "test" | "enable" | "disable" | "delete"): Promise<FormState> {
  await guard(org, id);
  const path = apiPath("orgs", org, "alert-channels", id);

  const result =
    command === "test"
      ? await api(`${path}/test`, { method: "POST" })
      : command === "delete"
        ? await api(path, { method: "DELETE" })
        : await api(path, { method: "PATCH", body: { enabled: command === "enable" } });

  const error = failed(result);
  if (error) return error;
  revalidatePath(`/app/${org}/alerts`);
  return { notice: command === "test" ? "Test alert sent." : "Done." };
}

export async function inviteMember(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const result = await api<{ data: { link: string } }>(apiPath("orgs", org, "invitations"), {
    method: "POST",
    body: { email: text(formData, "email", 254), role: text(formData, "role", 10) },
  });
  const error = failed(result);
  if (error || !result.ok) return error ?? {};
  revalidatePath(`/app/${org}/team`);
  // Email delivery is stubbed: show the link once so the owner can share it.
  return { notice: `Invitation created. Share this link (shown once): ${result.data.data.link}` };
}

export async function removeMember(org: string, id: string): Promise<FormState> {
  await guard(org, id);
  const error = failed(await api(apiPath("orgs", org, "members", id), { method: "DELETE" }));
  if (error) return error;
  revalidatePath(`/app/${org}/team`);
  return { notice: "Removed." };
}

export async function updateSettings(org: string, _prev: FormState, formData: FormData): Promise<FormState> {
  await guard(org);
  const error = failed(
    await api(apiPath("orgs", org), {
      method: "PATCH",
      body: { name: text(formData, "name", 120), status_page_title: text(formData, "status_page_title", 120) || null, status_page_public: formData.get("status_page_public") === "on" },
    }),
  );
  if (error) return error;
  revalidatePath(`/app/${org}`, "layout");
  return { notice: "Saved." };
}
