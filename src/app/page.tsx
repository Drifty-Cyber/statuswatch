import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto flex max-w-2xl flex-1 flex-col justify-center gap-6 px-6 py-16">
      <h1 className="text-4xl font-semibold tracking-tight">Statuswatch</h1>
      <p className="text-lg text-muted">
        Uptime monitoring for HTTP, keyword and TCP checks, with confirmed incidents, alerts and a public status
        page for every organisation.
      </p>
      <div className="flex gap-3">
        <Link href="/login" className="rounded-md bg-foreground px-4 py-2 text-background">Sign in</Link>
        <Link href="/register" className="rounded-md border border-border px-4 py-2">Create an organisation</Link>
      </div>
    </main>
  );
}
