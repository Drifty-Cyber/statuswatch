import type { Metadata } from "next";
import { Landing, landingMetadata } from "@/components/landing/landing";

/** What "/" serves to visitors with a session cookie (see rewrites in next.config.ts), so both stay static. */
export const metadata: Metadata = { ...landingMetadata, robots: { index: false } };

export default function SignedInHome() {
  return <Landing signedIn />;
}
