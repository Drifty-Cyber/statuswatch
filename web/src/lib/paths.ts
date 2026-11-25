export const SLUG_PATTERN = /^[a-z0-9-]{1,60}$/;
export const ID_PATTERN = /^[1-9][0-9]{0,17}$/;
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9]{64}$/;

export function isSlug(value: unknown): value is string {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

/** Only same-site relative paths, so ?next= cannot send people to another site. */
export function safeNextPath(next: unknown, fallback = "/app"): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return fallback;
  }
  if (/[\u0000-\u001f]/.test(next) || next.length > 300) {
    return fallback;
  }
  return next;
}

/** Builds an API path from untrusted segments; every segment is URL-encoded. */
export function apiPath(...segments: (string | number)[]): string {
  return "/" + segments.map((s) => encodeURIComponent(String(s))).join("/");
}

/**
 * Converts a <input type="datetime-local"> value, entered in UTC, to ISO 8601.
 * Returns null for anything that is not a real date.
 */
export function utcInputToIso(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
    return null;
  }
  const date = new Date(`${value.length === 16 ? `${value}:00` : value}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
