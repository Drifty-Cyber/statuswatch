import type { NextConfig } from "next";
import { securityHeaders } from "./src/lib/security-headers";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Do not write AGENTS.md into the repository on every dev start.
  agentRules: false,
  // Docker runs the standalone server; Vercel uses its own output format.
  output: process.env.VERCEL ? undefined : "standalone",
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async headers() {
    return securityHeaders;
  },
};

export default nextConfig;
