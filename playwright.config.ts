import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 60000,
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npx serve out --listen tcp://127.0.0.1:4173",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
    timeout: 120000,
  },
  projects: [
    { name: "desktop", testIgnore: /screenshots/, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "tablet", testIgnore: /screenshots/, use: { ...devices["Desktop Chrome"], viewport: { width: 768, height: 1024 } } },
    { name: "phone", testIgnore: /screenshots/, use: { ...devices["Pixel 5"], viewport: { width: 360, height: 740 } } },
    ...[
      [360, 800],
      [390, 844],
      [412, 915],
      [768, 1024],
      [900, 1200],
      [1280, 800],
      [1920, 1080],
    ].map(([width, height]) => ({
      name: `shot-${width}x${height}`,
      testMatch: /screenshots/,
      use: { ...devices["Desktop Chrome"], viewport: { width, height } },
    })),
  ],
});
