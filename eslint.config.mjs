import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    ".next-e2e/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "public/mediapipe/**",
    "public/audio/vad/**",
    "public/audio/pcm-capture.js",
    "test-results/**",
    "playwright-report/**",
    ".skill-mirror/**",
  ]),
]);
