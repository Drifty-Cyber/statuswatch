/** Runs once when a server starts. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { warnAboutSharedLimits } = await import("./server/client-ip");
  warnAboutSharedLimits();
}
