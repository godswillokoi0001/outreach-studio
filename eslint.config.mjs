import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    ".open-next/**",
    "out/**",
    "dist/**",
    "build/**",
    "node_modules/**",
    ".playwright-cli/**",
    "_reference/**",
    "next-env.d.ts",
  ]),
]);
