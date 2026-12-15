import type { NextConfig } from "next";
const config: NextConfig = {
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  agentRules: false,
  serverExternalPackages: ["@electric-sql/pglite", "postgres", "mammoth"],
  outputFileTracingIncludes: { "/*": ["./supabase/migrations/*.sql"] },
  outputFileTracingExcludes: {
    "/*": [
      "./.skill-mirror/**",
      "./.env*",
      "./output/**",
      "./test-results/**",
      "./spec/**",
    ],
  },
};
export default config;
