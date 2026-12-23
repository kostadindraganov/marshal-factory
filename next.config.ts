import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  env: { NEXT_PUBLIC_LIVE_UPDATES: process.env.NEXT_PUBLIC_LIVE_UPDATES ?? "on" },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
