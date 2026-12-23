import "server-only";

/** One JSON line per event. Callers pass ids and counts, never tokens, passwords, webhook URLs or emails. */
export function log(level: "info" | "warn" | "error", msg: string, data: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === "test") return;
  const line = JSON.stringify({ level, msg, ...data });
  if (level === "error") console.error(line);
  else console.log(line);
}

/** Records an unexpected error. Postgres "detail" is left out because it can quote row values. */
export function report(error: unknown, where: string): void {
  const e = error as { name?: string; message?: string; code?: string; stack?: string };
  log("error", "Unexpected error", { where, name: e?.name, code: e?.code, error: e?.message, stack: e?.stack?.split("\n").slice(1, 6).join(" | ") });
}
