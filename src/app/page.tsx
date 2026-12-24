import type { Metadata } from "next";
import { Landing, landingMetadata } from "@/components/landing/landing";

export const metadata: Metadata = landingMetadata;

export default function Home() {
  return <Landing signedIn={false} />;
}
