import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    "out/**",
    "kiosk/dist/**",
    "build/**",
    "next-env.d.ts",
    "playwright-report/**",
    "test-results/**",
    "android/**",
    "android-admin/**",
  ]),
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "better-sqlite3",
              message: "SQLite stays in the future kiosk process, not the static frontend.",
            },
            {
              name: "fs",
              message: "Filesystem access is server-only.",
            },
            {
              name: "node:fs",
              message: "Filesystem access is server-only.",
            },
            {
              name: "node:path",
              message: "Node path is server-only.",
            },
            {
              name: "drizzle-orm",
              message: "Drizzle stays with the future kiosk database.",
            },
          ],
          patterns: ["node:fs", "node:fs/*", "node:path", "node:path/*"],
        },
      ],
    },
  },
]);

export default eslintConfig;
