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
      // Only the global stylesheet uses Tailwind. CSS modules go through Next.js itself.
      "globals.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // "/" has two static versions; a visitor with a session cookie gets the one that says "Open dashboard".
  async rewrites() {
    return {
      beforeFiles: [{ source: "/", has: [{ type: "cookie", key: "sw_session", value: "[A-Za-z0-9]{64}" }], destination: "/welcome" }],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return securityHeaders;
  },
};

export default nextConfig;
