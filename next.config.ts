import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { assertBuildMode } from "./scripts/mode-check.mjs";

export default function nextConfig(phase: string): NextConfig {
  assertBuildMode(process.env);
  const devCatalog = phase === PHASE_DEVELOPMENT_SERVER && process.env.SYLVIA_DEV_CATALOG === "1";

  return {
    output: "export",
    trailingSlash: true,
    images: { unoptimized: true },
    turbopack: {
      root: path.join(__dirname),
      resolveAlias: devCatalog
        ? { "@/data/empty-catalog": "./src/data/private-catalog.generated.ts" }
        : {},
      rules: {
        "*.css": {
          loaders: ["@tailwindcss/turbopack"],
          as: "*.css",
        },
      },
    },
  };
}
